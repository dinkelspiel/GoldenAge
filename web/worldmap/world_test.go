package worldmap

import (
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestChunkRoundTrip(t *testing.T) {
	w := flatWorld(pos{-3, 40})
	w.set(-45, 70, 645, 53, 2)
	dir := t.TempDir()
	w.light().save(t, dir, nil)
	files, err := listRegions(dir)
	if err != nil || len(files) != 1 {
		t.Fatal(files, err)
	}
	got, err := readChunk(files[pos{-1, 1}].path, -3, 40)
	if err != nil {
		t.Fatal(err)
	}
	if *got != *w[pos{-3, 40}] {
		t.Error("the chunk changed on the way")
	}
	if c, err := readChunk(files[pos{-1, 1}].path, -4, 40); c != nil || err != nil {
		t.Error("a chunk that was never generated:", c, err)
	}
}

func TestDamagedChunks(t *testing.T) {
	good := encodeChunk(pos{0, 0}, flatWorld(pos{0, 0})[pos{0, 0}])
	flipped := slices.Clone(good)
	flipped[len(flipped)/2] ^= 0x55
	for name, body := range map[string][]byte{
		"cut off":        good[:len(good)/2],
		"changed":        flipped,
		"other position": encodeChunk(pos{5, 0}, flatWorld(pos{0, 0})[pos{0, 0}]),
		"no compression": {9, 1, 2, 3},
		"not a chunk":    {2, 0x78, 0x9c, 3, 0, 0, 0, 0, 1},
	} {
		if _, err := decodeChunk(body, 0, 0); !errors.Is(err, errDamaged) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// Offsets and lengths that point outside the file
	for _, header := range [][]byte{{0xff, 0xff, 0xff, 1}, {0, 0, 1, 1}, {0, 0, 2, 1}} {
		file := make([]byte, 3*sectorSize)
		copy(file, header)
		copy(file[2*sectorSize:], []byte{0x7f, 0xff, 0xff, 0xff, 2})
		if _, err := payload(readFrom(file), 0, 0); !errors.Is(err, errDamaged) {
			t.Errorf("header %v: %v", header, err)
		}
	}
}

func testMap(t *testing.T, dir string, cut int) *World {
	t.Helper()
	return NewWorld("overworld", "Overworld", dir, t.TempDir(), cut, 4, nil)
}

func update(t *testing.T, w *World) {
	t.Helper()
	if err := w.Update(); err != nil {
		t.Fatal(err)
	}
}

func hilly(seed int64, chunks []pos) testWorld {
	rnd := rand.New(rand.NewSource(seed))
	w := flatWorld(chunks...)
	for _, p := range chunks {
		for range 12 {
			x, z, h := p.X*16+rnd.Intn(16), p.Z*16+rnd.Intn(16), rnd.Intn(8)
			w.fill(x, 64, z, x, 64+h, z, uint8(1+rnd.Intn(5)))
		}
	}
	return w.light()
}

// A coarse column has to be the exact copy of a level 0 column below it
func TestCoarseLevelsOnlyCopy(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	hilly(3, square(-9, 12)).save(t, dir, nil)
	w := testMap(t, dir, 0)
	update(t, w)
	type column struct{ x, z int }
	base := map[column][]cell{}
	for k := range w.tiles {
		if k.Level == 0 {
			tl, _ := w.loadTile(k)
			for x := 0; x < 64; x++ {
				for z := 0; z < 64; z++ {
					base[column{k.X*64 + x, k.Z*64 + z}] = tl.expand(x, z)
				}
			}
		}
	}
	levels := map[int]int{}
	for k := range w.tiles {
		levels[k.Level]++
		if k.Level == 0 {
			continue
		}
		tl, _ := w.loadTile(k)
		size := 1 << k.Level
		for x := -1; x <= 64; x += 5 {
			for z := -1; z <= 64; z += 5 {
				got, found, ground := tl.expand(x, z), false, false
				for i := 0; i < size; i++ {
					for j := 0; j < size; j++ {
						b := base[column{(k.X*64+x)*size + i, (k.Z*64+z)*size + j}]
						if b == nil || b[0].aux == auxVoid {
							continue
						}
						ground = true
						found = found || slices.Equal(b, got)
					}
				}
				if ground && !found || !ground && got[0].aux != auxVoid {
					t.Fatalf("%v column %d, %d is not from below", k, x, z)
				}
			}
		}
	}
	for l := 0; l <= maxLevel; l++ {
		if levels[l] == 0 {
			t.Errorf("no tiles at level %d", l)
		}
	}
}

func tileFiles(t *testing.T, w *World) map[string]string {
	t.Helper()
	files := map[string]string{}
	filepath.Walk(w.cache, func(path string, info os.FileInfo, err error) error {
		if err == nil && strings.HasSuffix(path, ".gz") {
			b, _ := os.ReadFile(path)
			rel, _ := filepath.Rel(w.cache, path)
			files[rel] = string(b)
		}
		return nil
	})
	return files
}

func TestChangesEqualRebuild(t *testing.T) {
	for _, cut := range []int{0, 90} {
		t.Run(fmt.Sprintf("cut %d", cut), func(t *testing.T) {
			t.Parallel()
			testChangesEqualRebuild(t, cut)
		})
	}
}

func testChangesEqualRebuild(t *testing.T, cut int) {
	dir := t.TempDir()
	chunks := square(-5, 5)
	world := hilly(1, chunks)
	world.save(t, dir, nil)
	w := testMap(t, dir, cut)
	update(t, w)
	rnd := rand.New(rand.NewSource(5))
	for range 5 {
		for range 3 {
			p := chunks[rnd.Intn(len(chunks))]
			if world[p] == nil {
				continue
			}
			// Chunk corners matter most: they show in up to four tiles, and in the borders above
			x, z := p.X*16+rnd.Intn(2)*15, p.Z*16+rnd.Intn(2)*15
			world.fill(x, 40, z, x, 64+rnd.Intn(30), z, uint8(rnd.Intn(2)*45))
		}
		world.light().save(t, dir, nil)
		update(t, w)
	}
	// New ground, and ground that is gone
	world[pos{6, 3}] = flatWorld(pos{6, 3})[pos{6, 3}]
	delete(world, pos{-5, -5})
	world.light().save(t, dir, nil)
	update(t, w)

	fresh := testMap(t, dir, cut)
	update(t, fresh)
	got, want := tileFiles(t, w), tileFiles(t, fresh)
	if len(got) != len(want) {
		t.Errorf("cut %d: %d tiles, a rebuild has %d", cut, len(got), len(want))
	}
	for name := range want {
		if got[name] != want[name] {
			t.Errorf("cut %d: tile %s differs from a rebuild", cut, name)
		}
	}
	for k, v := range fresh.tiles {
		if w.tiles[k] != v {
			t.Errorf("cut %d: manifest entry %v differs", cut, k)
		}
	}
}

func TestHiddenChangesStayHidden(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	world := flatWorld(square(-2, 5)...).light()
	world.save(t, dir, nil)
	var news []TileChange
	w := NewWorld("overworld", "", dir, t.TempDir(), 0, 2, func(_ *World, c []TileChange) { news = append(news, c...) })
	update(t, w)
	before := w.manifest()
	stat, _ := os.Stat(w.tilePath(tileKey{0, 0, 0}))
	time.Sleep(20 * time.Millisecond)

	world.fill(20, 20, 20, 30, 24, 30, 0) // somebody digs out a base
	world.set(22, 20, 22, chest)
	world.light().save(t, dir, nil)
	update(t, w)
	if !bytes.Equal(before, w.manifest()) || len(news) > 0 {
		t.Error("digging underground shows in the manifest or the messages")
	}
	if now, _ := os.Stat(w.tilePath(tileKey{0, 0, 0})); !now.ModTime().Equal(stat.ModTime()) {
		t.Error("an unchanged tile was written again")
	}

	world.set(21, 64, 21, chest) // the column that every level picks
	world.light().save(t, dir, nil)
	update(t, w)
	for level := 0; level <= maxLevel; level++ {
		if !slices.ContainsFunc(news, func(c TileChange) bool { return c.Key == tileKey{level, 0, 0} }) {
			t.Errorf("a chest on the surface doesn't show at level %d", level)
		}
	}
}

func TestHalfWrittenChunkKeepsTile(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	world := flatWorld(square(-2, 5)...).light()
	world.save(t, dir, nil)
	w := testMap(t, dir, 0)
	update(t, w)
	before := tileFiles(t, w)

	world.set(5, 64, 5, chest)
	world.set(20, 64, 5, chest)
	world.light()
	whole := encodeChunk(pos{0, 0}, world[pos{0, 0}])
	world.save(t, dir, map[pos][]byte{{0, 0}: whole[:len(whole)/2]})
	update(t, w)
	if got := tileFiles(t, w); got["0/0.0.gz"] != before["0/0.0.gz"] {
		t.Error("a tile was made from a half written chunk")
	}
	world.save(t, dir, nil)
	update(t, w)
	tl, _ := w.loadTile(tileKey{0, 0, 0})
	check(t, tl, []want{{"in the damaged chunk", 5, 64, 5, chest, true}, {"next to it", 20, 64, 5, chest, true}})
	if _, err := os.Stat(w.journalPath()); err == nil {
		t.Error("the journal is still there")
	}
}

func TestDamagedForGood(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	world := flatWorld(square(0, 3)...).light()
	world.save(t, dir, map[pos][]byte{{1, 1}: {2, 1, 2, 3}})
	w := testMap(t, dir, 0)
	update(t, w)
	tl, _ := w.loadTile(tileKey{0, 0, 0})
	if got := tl.expand(20, 20)[0]; got.aux != auxVoid {
		t.Error("a damaged chunk shows", got)
	}
	check(t, tl, []want{{"next to a damaged chunk", 5, 63, 5, 2, true}})
}

// A chunk that was drawn as missing for a while and comes back as it was
func TestRepairedChunkComesBack(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	world := flatWorld(square(0, 3)...).light()
	world.save(t, dir, nil)
	w := testMap(t, dir, 0)
	update(t, w)
	bad := map[pos][]byte{{1, 1}: {2, 1, 2, 3}}
	world.set(5, 64, 5, chest) // a change next to it, which has to show in the end
	world.light().save(t, dir, bad)
	for range damagedPolls + 1 {
		update(t, w)
	}
	tl, _ := w.loadTile(tileKey{0, 0, 0})
	if got := tl.expand(20, 20)[0]; got.aux != auxVoid {
		t.Fatal("the damaged chunk still shows", got)
	}
	world.save(t, dir, nil)
	update(t, w)
	tl, _ = w.loadTile(tileKey{0, 0, 0})
	check(t, tl, []want{{"in the repaired chunk", 20, 63, 20, 2, true}, {"the change", 5, 64, 5, chest, true}})
}

// An error at one poll may delay a change, but not lose it
func TestFailedPollLosesNothing(t *testing.T) {
	t.Parallel()
	for name, fail := range map[string]func(t *testing.T, dir string, w *World) (repair func()){
		"unreadable region": func(t *testing.T, dir string, w *World) func() {
			files, _ := listRegions(dir)
			path := files[pos{1, 0}].path
			now := time.Now().Add(time.Minute)
			os.Chtimes(path, now, now)
			os.Chmod(path, 0)
			return func() { os.Chmod(path, 0o644) }
		},
		"unwritable cache": func(t *testing.T, dir string, w *World) func() {
			os.Chmod(w.cache, 0o555)
			return func() { os.Chmod(w.cache, 0o755) }
		},
	} {
		t.Run(name, func(t *testing.T) {
			if os.Getuid() == 0 {
				t.Skip("root can read and write everything")
			}
			dir := t.TempDir()
			world := flatWorld(append(square(0, 3), square(32, 33)...)...).light()
			for _, p := range square(0, 1) {
				world[pos{p.X + 32, p.Z}] = flatWorld(pos{p.X + 32, p.Z})[pos{p.X + 32, p.Z}]
			}
			world.light().save(t, dir, nil)
			w := testMap(t, dir, 0)
			update(t, w)
			world.set(5, 64, 5, chest)
			world.light().save(t, dir, nil)
			repair := fail(t, dir, w)
			err := w.Update()
			repair()
			if err == nil {
				t.Fatal("the poll should have failed")
			}
			update(t, w)
			tl, _ := w.loadTile(tileKey{0, 0, 0})
			check(t, tl, []want{{"the change of the failed poll", 5, 64, 5, chest, true}})
		})
	}
}

func TestCrashDuringUpdate(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	world := flatWorld(square(-2, 5)...).light()
	world.save(t, dir, nil)
	w := testMap(t, dir, 0)
	update(t, w)
	world.set(5, 64, 5, chest)
	world.light().save(t, dir, nil)

	// The level 0 tile was replaced, but nothing above it, and the index is the old one
	k := tileKey{0, 0, 0}
	tl, err := w.makeTile(k, nil, func(pos) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	writeGob(w.journalPath(), []tileKey{k})
	w.writeTile(k, tl)

	again := NewWorld("overworld", "", dir, filepath.Dir(w.cache), 0, 2, nil)
	update(t, again)
	fresh := testMap(t, dir, 0)
	update(t, fresh)
	if !bytes.Equal(again.manifest(), fresh.manifest()) {
		t.Error("the levels above were not repaired")
	}
}

func TestMissingWorld(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	w := testMap(t, dir, 0)
	update(t, w)
	if w.info().State != StateEmpty {
		t.Error("an empty folder gives", w.info().State)
	}
	flatWorld(pos{0, 0}).light().save(t, dir, nil)
	update(t, w)
	if w.info().State != StateReady {
		t.Error("state", w.info().State)
	}
	os.Rename(dir, dir+"-gone")
	if err := w.Update(); err == nil {
		t.Error("no error for a missing world")
	}
	if len(tileFiles(t, w)) == 0 {
		t.Error("the tiles were thrown away")
	}
	os.Rename(dir+"-gone", dir)
	update(t, w)
}

func TestHTTP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	world := flatWorld(square(0, 3)...).light()
	world.set(5, 40, 5, coal)
	world.save(t, dir, nil)
	m := New(Config{WorldDir: dir, CacheDir: t.TempDir(), Workers: 2})
	update(t, m.worlds[0])
	r := gin.New()
	m.Register(r)
	get := func(path string, header ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		for _, h := range header {
			req.Header.Set("Accept-Encoding", h)
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		for _, h := range []string{"Last-Modified", "ETag"} {
			if rec.Header().Get(h) != "" {
				t.Errorf("%s has %s", path, h)
			}
		}
		return rec
	}
	hash := m.worlds[0].tiles[tileKey{0, 0, 0}].Hash
	url := "/api/map/worlds/overworld/tiles/0/0/0"
	packed, plain := get(url, "gzip"), get(url)
	z, err := gzip.NewReader(packed.Body)
	if err != nil {
		t.Fatal(err)
	}
	unpacked, _ := io.ReadAll(z)
	if !bytes.Equal(unpacked, plain.Body.Bytes()) || len(unpacked) == 0 {
		t.Error("gzip and plain differ")
	}
	if c := plain.Header().Get("Cache-Control"); c != "no-store" {
		t.Error("without a version:", c)
	}
	if c := get(url + "?v=" + hex(hash)).Header().Get("Cache-Control"); !strings.Contains(c, "immutable") {
		t.Error("with the right version:", c)
	}
	if c := get(url + "?v=00000000").Header().Get("Cache-Control"); c != "no-store" {
		t.Error("with an old version:", c)
	}
	for _, path := range []string{"/api/map/worlds/overworld/tiles/0/99/0", "/api/map/worlds/x/tiles/0/0/0",
		"/api/map/worlds/overworld/tiles/0/..%2f..%2findex.gob/0", "/api/map/textures/terrain.png"} {
		if code := get(path).Code; code != http.StatusNotFound {
			t.Errorf("%s: %d", path, code)
		}
	}
	if body := get("/api/map").Body.String(); !strings.Contains(body, `"state":"ready"`) || !strings.Contains(body, `"textures":false`) {
		t.Error(body)
	}
}

func hex(v uint32) string {
	const digits = "0123456789abcdef"
	b := make([]byte, 8)
	for i := range b {
		b[i] = digits[v>>(28-4*i)&15]
	}
	return string(b)
}
