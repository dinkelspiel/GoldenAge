package worldmap

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func testHub(t *testing.T) (*hub, func(path string) *websocket.Conn) {
	h := newHub(1, func(id int64, secret string) (bool, error) { return id == 1 && secret == "right" || id == 2, nil })
	mux := http.NewServeMux()
	mux.HandleFunc("/plugin", h.servePlugin)
	mux.HandleFunc("/live", h.serveBrowser)
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return h, func(path string) *websocket.Conn {
		c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		return c
	}
}

func read(t *testing.T, c *websocket.Conn) map[string]any {
	t.Helper()
	var m map[string]any
	if err := c.ReadJSON(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func send(t *testing.T, c *websocket.Conn, s string) {
	t.Helper()
	if err := c.WriteMessage(websocket.TextMessage, []byte(s)); err != nil {
		t.Fatal(err)
	}
}

const hello = `{"type":"hello","protocol":1,"serverId":1,"serverSecret":"right"}`

func TestPluginRefused(t *testing.T) {
	_, dial := testHub(t)
	for name, c := range map[string]struct {
		message string
		code    int
	}{
		"wrong secret":  {`{"type":"hello","protocol":1,"serverId":1,"serverSecret":"RIGHT"}`, codeRefused},
		"other server":  {`{"type":"hello","protocol":1,"serverId":2,"serverSecret":"right"}`, codeRefused},
		"no hello":      {`{"type":"players","players":[]}`, codeMalformed},
		"not json":      {`x`, codeMalformed},
		"no server id":  {`{"type":"hello","protocol":1,"serverSecret":"right"}`, codeMalformed},
		"other version": {`{"type":"hello","protocol":2,"serverId":1,"serverSecret":"right"}`, codeMalformed},
	} {
		conn := dial("/plugin")
		send(t, conn, c.message)
		if m := read(t, conn); m["type"] != "error" {
			t.Errorf("%s: %v", name, m)
		}
		if _, _, err := conn.ReadMessage(); !websocket.IsCloseError(err, c.code) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestPlayersReachBrowsers(t *testing.T) {
	_, dial := testHub(t)
	live := dial("/live")
	if m := read(t, live); m["online"] != false || len(m["players"].([]any)) != 0 {
		t.Error("before the plugin:", m)
	}
	plugin := dial("/plugin")
	send(t, plugin, hello)
	if m := read(t, plugin); m["type"] != "welcome" {
		t.Fatal(m)
	}
	if m := read(t, live); m["online"] != true {
		t.Error("after the plugin:", m)
	}
	send(t, plugin, `{"type":"players","ip":"1.2.3.4","players":[
		{"name":"Notch","world":"overworld","x":1.5,"y":64,"z":-3,"yaw":90,"pitch":0,"ip":"1.2.3.4"},
		{"name":"jeb_","world":"other","x":7,"y":7,"z":7},
		{"name":"<img>","world":"other"},
		{"name":"Lost","world":"nether"}]}`)
	m := read(t, live)
	b, _ := json.Marshal(m["players"])
	if string(b) != `[{"name":"Notch","pitch":0,"world":"overworld","x":1.5,"y":64,"yaw":90,"z":-3},{"name":"jeb_","world":"other"}]` {
		t.Error(string(b))
	}

	// A second connection takes over, and the first can no longer say anything
	second := dial("/plugin")
	send(t, second, hello)
	read(t, second)
	if _, _, err := plugin.ReadMessage(); !websocket.IsCloseError(err, codeReplaced) {
		t.Error("the first connection:", err)
	}
	if m := read(t, live); m["online"] != true || len(m["players"].([]any)) != 0 {
		t.Error("after the takeover:", m)
	}
	second.Close()
	if m := read(t, live); m["online"] != false {
		t.Error("after the plugin left:", m)
	}
}

func TestBrowsersOnlyReceive(t *testing.T) {
	h, dial := testHub(t)
	live := dial("/live")
	read(t, live)
	send(t, live, `{"type":"players","players":[{"name":"Fake","world":"other"}]}`)
	if _, _, err := live.ReadMessage(); !websocket.IsCloseError(err, websocket.ClosePolicyViolation) {
		t.Error(err)
	}
	if strings.Contains(string(h.players), "Fake") {
		t.Error("a browser added a player")
	}
}

func TestTileNews(t *testing.T) {
	h, dial := testHub(t)
	live := dial("/live")
	read(t, live)
	h.worldChanged(&World{ID: "nether"}, []TileChange{{Key: tileKey{0, -1, 2}, Info: tileInfo{3, 90, 4000000000}}, {Key: tileKey{1, 0, 0}, Gone: true}})
	b, _ := json.Marshal(read(t, live))
	if string(b) != `{"tiles":[[0,-1,2,3,90,4000000000],[1,0,0]],"type":"tiles","world":"nether"}` {
		t.Error(string(b))
	}
}
