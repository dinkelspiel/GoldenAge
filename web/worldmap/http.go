// Package worldmap serves the public surface of a beta 1.7.3 world to the map page. docs/MAP.md describes it.
package worldmap

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

type Config struct {
	WorldDir, NetherDir string // folders that hold region files, empty when there is none
	CacheDir            string
	ClientJar           string
	NetherCut           int
	Workers             int
	Poll                time.Duration
	ServerID            int64
	// Authorize tells whether the secret belongs to the server
	Authorize func(id int64, secret string) (bool, error)
}

type Map struct {
	config   Config
	worlds   []*World
	textures map[string][]byte
	hub      *hub
	stop     chan struct{}
}

func New(c Config) *Map {
	m := &Map{config: c, textures: loadTextures(c.ClientJar), stop: make(chan struct{})}
	m.hub = newHub(c.ServerID, c.Authorize)
	notify := func(w *World, changes []TileChange) { m.hub.worldChanged(w, changes) }
	if c.WorldDir != "" {
		m.worlds = append(m.worlds, NewWorld("overworld", "Overworld", c.WorldDir, c.CacheDir, 0, c.Workers, notify))
	}
	if c.NetherDir != "" {
		m.worlds = append(m.worlds, NewWorld("nether", "Nether", c.NetherDir, c.CacheDir, c.NetherCut, c.Workers, notify))
	}
	m.hub.greeting = func() []any {
		var states []any
		for _, w := range m.worlds {
			states = append(states, stateMessage(w))
		}
		return states
	}
	return m
}

func (m *Map) Start() {
	for _, w := range m.worlds {
		go w.Run(m.config.Poll, m.stop)
	}
}

func (m *Map) Stop() { close(m.stop) }

func (m *Map) world(id string) *World {
	for _, w := range m.worlds {
		if w.ID == id {
			return w
		}
	}
	return nil
}

func (m *Map) Register(r gin.IRouter) {
	r.GET("/api/map", m.getInfo)
	r.GET("/api/map/plugin", func(c *gin.Context) { m.hub.servePlugin(c.Writer, c.Request) })
	r.GET("/api/map/live", func(c *gin.Context) { m.hub.serveBrowser(c.Writer, c.Request) })
	r.GET("/api/map/textures/:name", m.getTexture)
	r.GET("/api/map/worlds/:world/manifest", m.getManifest)
	r.GET("/api/map/worlds/:world/tiles/:level/:x/:z", m.getTile)
}

type worldInfo struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	State    State   `json:"state"`
	Progress float64 `json:"progress"`
	Cut      int     `json:"cut,omitempty"`
}

func (w *World) info() worldInfo {
	w.mu.RLock()
	defer w.mu.RUnlock()
	return worldInfo{w.ID, w.Name, w.state, w.progress, w.cut}
}

func (m *Map) getInfo(c *gin.Context) {
	worlds := []worldInfo{}
	for _, w := range m.worlds {
		worlds = append(worlds, w.info())
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"worlds": worlds, "textures": m.textures != nil})
}

func (m *Map) getTexture(c *gin.Context) {
	data := m.textures[c.Param("name")]
	if data == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "no such texture"})
		return
	}
	c.Header("Cache-Control", "public, max-age=86400")
	c.Data(http.StatusOK, "image/png", data)
}

// manifest lists every tile
func (w *World) manifest() []byte {
	w.mu.RLock()
	tiles := w.tiles
	w.mu.RUnlock()
	keys := make([]tileKey, 0, len(tiles))
	for k := range tiles {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		a, b := keys[i], keys[j]
		if a.Level != b.Level {
			return a.Level < b.Level
		}
		return a.X < b.X || a.X == b.X && a.Z < b.Z
	})
	out := binary.LittleEndian.AppendUint32([]byte{formatVersion}, uint32(len(keys)))
	for _, k := range keys {
		t := tiles[k]
		out = append(out, uint8(k.Level))
		out = binary.LittleEndian.AppendUint16(out, uint16(k.X))
		out = binary.LittleEndian.AppendUint16(out, uint16(k.Z))
		out = append(out, t.MinY, t.MaxY)
		out = binary.LittleEndian.AppendUint32(out, t.Hash)
	}
	return out
}

func (m *Map) getManifest(c *gin.Context) {
	w := m.world(c.Param("world"))
	if w == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "no such world"})
		return
	}
	var buf bytes.Buffer
	z := gzip.NewWriter(&buf)
	z.Write(w.manifest())
	z.Close()
	c.Header("Cache-Control", "no-store")
	sendGzip(c, buf.Bytes())
}

func (m *Map) getTile(c *gin.Context) {
	w := m.world(c.Param("world"))
	level, errL := strconv.Atoi(c.Param("level"))
	x, errX := strconv.Atoi(c.Param("x"))
	z, errZ := strconv.Atoi(c.Param("z"))
	notFound := func() {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusNotFound, gin.H{"error": "no such tile"})
	}
	if w == nil || errL != nil || errX != nil || errZ != nil {
		notFound()
		return
	}
	k := tileKey{level, x, z}
	w.mu.RLock()
	_, ok := w.tiles[k]
	w.mu.RUnlock()
	if !ok {
		notFound()
		return
	}
	data, err := os.ReadFile(w.tilePath(k))
	if err != nil {
		notFound()
		return
	}
	// The hash comes from the bytes that are sent, not from the manifest: the file may just have been replaced. No header
	// may tell when that was.
	if hash := fmt.Sprintf("%08x", gzipHash(data)); c.Query("v") == hash {
		c.Header("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		c.Header("Cache-Control", "no-store")
	}
	sendGzip(c, data)
}

func sendGzip(c *gin.Context, data []byte) {
	c.Header("Vary", "Accept-Encoding")
	if strings.Contains(c.GetHeader("Accept-Encoding"), "gzip") {
		c.Header("Content-Encoding", "gzip")
		c.Header("Content-Length", strconv.Itoa(len(data)))
		c.Data(http.StatusOK, "application/octet-stream", data)
		return
	}
	r, err := gzip.NewReader(bytes.NewReader(data))
	if err == nil {
		data, err = io.ReadAll(r)
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "damaged tile"})
		return
	}
	c.Data(http.StatusOK, "application/octet-stream", data)
}
