package worldmap

import (
	"encoding/json"
	"log"
	"math"
	"net/http"
	"regexp"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	helloTimeout  = 10 * time.Second
	pingInterval  = 20 * time.Second
	silence       = 30 * time.Second
	writeTimeout  = 10 * time.Second
	pluginLimit   = 64 << 10
	maxPlayers    = 1000
	maxBrowsers   = 2000
	sendInterval  = 200 * time.Millisecond
	codeMalformed = 4400
	codeRefused   = 4401
	codeReplaced  = 4409
)

type player struct {
	Name  string   `json:"name"`
	World string   `json:"world"`
	X     *float64 `json:"x,omitempty"`
	Y     *float64 `json:"y,omitempty"`
	Z     *float64 `json:"z,omitempty"`
	Yaw   *float64 `json:"yaw,omitempty"`
	Pitch *float64 `json:"pitch,omitempty"`
}

type pluginMessage struct {
	Type         string   `json:"type"`
	Protocol     int      `json:"protocol"`
	ServerID     *int64   `json:"serverId"`
	ServerSecret string   `json:"serverSecret"`
	Players      []player `json:"players"`
}

// hub takes players from the plugin and hands them, and news about the tiles, to the browsers
type hub struct {
	serverID  int64
	authorize func(int64, string) (bool, error)
	greeting  func() []any // what a browser hears first, before the players
	upgrader  websocket.Upgrader

	mu       sync.Mutex
	plugin   *websocket.Conn
	players  []byte // the latest message, ready to send
	browsers map[*browser]bool
}

type browser struct {
	wake    chan struct{}
	players []byte   // newest only: a slow browser skips positions
	events  [][]byte // these must all arrive
	broken  bool
}

func newHub(serverID int64, authorize func(int64, string) (bool, error)) *hub {
	h := &hub{serverID: serverID, authorize: authorize, browsers: map[*browser]bool{}}
	// Browsers only ever receive what is public anyway, and the plugin has its secret, so the origin tells nothing
	h.upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, HandshakeTimeout: 10 * time.Second}
	h.players = playersMessage(false, nil)
	return h
}

func playersMessage(online bool, players []player) []byte {
	if players == nil {
		players = []player{}
	}
	b, _ := json.Marshal(struct {
		Type    string   `json:"type"`
		Online  bool     `json:"online"`
		Players []player `json:"players"`
	}{"players", online, players})
	return b
}

func closeWith(c *websocket.Conn, code int, message string) {
	deadline := time.Now().Add(writeTimeout)
	c.SetWriteDeadline(deadline)
	if message != "" {
		c.WriteJSON(map[string]string{"type": "error", "message": message})
	}
	c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, message), deadline)
	c.Close()
}

func (h *hub) servePlugin(w http.ResponseWriter, r *http.Request) {
	c, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer c.Close()
	c.SetReadLimit(pluginLimit)
	c.SetReadDeadline(time.Now().Add(helloTimeout))

	var hello pluginMessage
	if err := c.ReadJSON(&hello); err != nil || hello.Type != "hello" || hello.ServerID == nil {
		closeWith(c, codeMalformed, "expected a hello message")
		return
	}
	if hello.Protocol != 1 {
		closeWith(c, codeMalformed, "unknown protocol version")
		return
	}
	ok := false
	if *hello.ServerID == h.serverID {
		if ok, err = h.authorize(*hello.ServerID, hello.ServerSecret); err != nil {
			log.Printf("map: checking the plugin's secret: %v", err)
			closeWith(c, websocket.CloseInternalServerErr, "could not check the secret")
			return
		}
	}
	if !ok {
		log.Printf("map: refused a plugin with server id %d", *hello.ServerID)
		time.Sleep(time.Second) // makes guessing slow
		closeWith(c, codeRefused, "wrong server id or secret")
		return
	}

	// Written before the connection is shared, so that nothing else writes at the same time
	c.SetWriteDeadline(time.Now().Add(writeTimeout))
	if err := c.WriteJSON(map[string]string{"type": "welcome"}); err != nil {
		return
	}
	h.mu.Lock()
	old := h.plugin
	h.plugin = c
	h.mu.Unlock()
	if old != nil {
		old.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(codeReplaced, "replaced"), time.Now().Add(writeTimeout))
		old.Close()
	}
	h.setPlayers(c, true, nil)
	log.Print("map: plugin connected")

	done := make(chan struct{})
	defer func() {
		close(done)
		h.mu.Lock()
		current := h.plugin == c
		h.mu.Unlock()
		if current {
			h.setPlayers(c, false, nil)
			log.Print("map: plugin disconnected")
			h.mu.Lock()
			if h.plugin == c {
				h.plugin = nil
			}
			h.mu.Unlock()
		}
	}()
	go func() {
		ticker := time.NewTicker(pingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				c.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout))
			}
		}
	}()

	c.SetPongHandler(func(string) error { return c.SetReadDeadline(time.Now().Add(silence)) })
	for {
		c.SetReadDeadline(time.Now().Add(silence))
		var m pluginMessage
		_, data, err := c.ReadMessage()
		if err != nil {
			return
		}
		if err := json.Unmarshal(data, &m); err != nil || m.Type != "players" || len(m.Players) > maxPlayers {
			closeWith(c, codeMalformed, "expected a players message")
			return
		}
		h.setPlayers(c, true, cleanPlayers(m.Players))
	}
}

var playerName = regexp.MustCompile(`^[A-Za-z0-9_]{1,16}$`)

// cleanPlayers drops what the page could not show
func cleanPlayers(players []player) []player {
	clean := []player{}
	for _, p := range players {
		if !playerName.MatchString(p.Name) {
			continue
		}
		if p.World == "overworld" || p.World == "nether" {
			complete := true
			for _, v := range []*float64{p.X, p.Y, p.Z, p.Yaw, p.Pitch} {
				complete = complete && v != nil && math.Abs(*v) < 1e8
			}
			if complete {
				clean = append(clean, p)
			}
			continue
		}
		clean = append(clean, player{Name: p.Name, World: "other"})
	}
	return clean
}

// setPlayers publishes a list if it comes from the current plugin connection
func (h *hub) setPlayers(from *websocket.Conn, online bool, players []player) {
	message := playersMessage(online, players)
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.plugin != from || string(message) == string(h.players) {
		return
	}
	h.players = message
	for b := range h.browsers {
		b.players = message
		b.poke()
	}
}

func (b *browser) poke() {
	select {
	case b.wake <- struct{}{}:
	default:
	}
}

func (h *hub) broadcast(message any) {
	data, err := json.Marshal(message)
	if err != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for b := range h.browsers {
		if len(b.events) >= 100 {
			b.broken = true // too slow; it fetches everything again when it reconnects
		} else {
			b.events = append(b.events, data)
		}
		b.poke()
	}
}

func stateMessage(w *World) any {
	info := w.info()
	return map[string]any{"type": "world", "world": info.ID, "state": info.State, "progress": info.Progress}
}

// worldChanged tells the browsers about changed tiles, or without changes about the world's new state
func (h *hub) worldChanged(w *World, changes []TileChange) {
	if changes == nil {
		h.broadcast(stateMessage(w))
		return
	}
	const perMessage = 2000
	for len(changes) > 0 {
		n := min(len(changes), perMessage)
		tiles := make([][]int64, 0, n)
		for _, c := range changes[:n] {
			t := []int64{int64(c.Key.Level), int64(c.Key.X), int64(c.Key.Z)}
			if !c.Gone {
				t = append(t, int64(c.Info.MinY), int64(c.Info.MaxY), int64(c.Info.Hash))
			}
			tiles = append(tiles, t)
		}
		h.broadcast(map[string]any{"type": "tiles", "world": w.ID, "tiles": tiles})
		changes = changes[n:]
	}
}

func (h *hub) serveBrowser(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	full := len(h.browsers) >= maxBrowsers
	h.mu.Unlock()
	if full {
		http.Error(w, "too many connections", http.StatusServiceUnavailable)
		return
	}
	c, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer c.Close()
	b := &browser{wake: make(chan struct{}, 1)}
	h.mu.Lock()
	b.players = h.players
	h.browsers[b] = true
	h.mu.Unlock()
	// The state may have changed since the page asked for it. Looked up after joining, so that no change falls in between.
	if h.greeting != nil {
		for _, m := range h.greeting() {
			if data, err := json.Marshal(m); err == nil {
				h.mu.Lock()
				b.events = append(b.events, data)
				h.mu.Unlock()
			}
		}
	}
	b.poke()
	defer func() {
		h.mu.Lock()
		delete(h.browsers, b)
		h.mu.Unlock()
	}()

	// Receive only. Reading is still needed for pongs and to notice that the browser has left.
	gone := make(chan struct{})
	go func() {
		defer close(gone)
		c.SetReadLimit(512)
		c.SetReadDeadline(time.Now().Add(2 * silence))
		c.SetPongHandler(func(string) error { return c.SetReadDeadline(time.Now().Add(2 * silence)) })
		if _, _, err := c.ReadMessage(); err == nil {
			c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "receive only"), time.Now().Add(time.Second))
		}
	}()

	ping := time.NewTicker(pingInterval)
	defer ping.Stop()
	for {
		select {
		case <-gone:
			return
		case <-ping.C:
			if c.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)) != nil {
				return
			}
		case <-b.wake:
			h.mu.Lock()
			messages, broken := b.events, b.broken
			if b.players != nil {
				messages = append(messages, b.players)
			}
			b.players, b.events = nil, nil
			h.mu.Unlock()
			if broken {
				return
			}
			c.SetWriteDeadline(time.Now().Add(writeTimeout))
			for _, m := range messages {
				if c.WriteMessage(websocket.TextMessage, m) != nil {
					return
				}
			}
			select { // at most a few messages per second for each browser
			case <-gone:
				return
			case <-time.After(sendInterval):
			}
		}
	}
}
