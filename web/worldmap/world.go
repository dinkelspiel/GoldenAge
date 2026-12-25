package worldmap

import (
	"encoding/gob"
	"errors"
	"fmt"
	"log"
	"maps"
	"math"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// filterVersion is part of the cache key. Raise it whenever the filter, the block tables or the level scheme change, so that tiles made by
// the old rules are thrown away.
const filterVersion = 1

type State string

const (
	StateLoading State = "loading"
	StateReady   State = "ready"
	StateEmpty   State = "empty"
	StateError   State = "error"
)

type tileInfo struct {
	MinY, MaxY uint8
	Hash       uint32
}

// TileChange tells that a tile is new or different, or gone
type TileChange struct {
	Key  tileKey
	Info tileInfo
	Gone bool
}

type chunkRecord struct {
	Payload uint32 // CRC of the compressed bytes, 0 when there is no chunk
	Content uint64 // hash of blocks, data and sky light, 0 when unknown
}

type regionRecord struct {
	Size   int64
	MTime  int64
	Chunks [regionChunks * regionChunks]chunkRecord
}

type index struct {
	Key     string
	Regions map[pos]*regionRecord
	Tiles   map[tileKey]tileInfo
}

// World turns one world folder into tiles and keeps them up to date
type World struct {
	ID, Name string

	dir     string
	cache   string
	cut     int
	workers int
	notify  func(*World, []TileChange) // nil changes: the state changed

	mu       sync.RWMutex
	state    State
	progress float64
	tiles    map[tileKey]tileInfo

	// The rest is only used by the goroutine that runs the world, and its workers
	idx index
	// Level 0 tiles whose chunks changed, until they have been rebuilt. The records are already up to date by then, so
	// nothing else remembers them when something fails on the way.
	pending map[tileKey]bool
	warned  map[pos]bool
	// How many rebuilds in a row could not read a chunk. One that is being written is fine a moment later.
	damaged map[pos]int
}

// After this many polls a damaged chunk is taken as missing, so that it doesn't keep its neighbours from being updated
const damagedPolls = 10

func NewWorld(id, name, dir, cache string, cut, workers int, notify func(*World, []TileChange)) *World {
	return &World{ID: id, Name: name, dir: dir, cache: filepath.Join(cache, id), cut: cut, workers: max(1, workers),
		notify: notify, state: StateLoading, tiles: map[tileKey]tileInfo{}, warned: map[pos]bool{}, damaged: map[pos]int{}, pending: map[tileKey]bool{}}
}

func (w *World) key() string {
	return fmt.Sprintf("format %d, filter %d, cut %d, from %s", formatVersion, filterVersion, w.cut, w.dir)
}

// ring is how many chunks around a tile decide what it shows. Calculated light travels up to 15 blocks.
func (w *World) ring() int {
	if w.cut > 0 {
		return 2
	}
	return 1
}

// Run loads or builds the tiles and then follows the changes until stop is closed
func (w *World) Run(poll time.Duration, stop <-chan struct{}) {
	problem := ""
	for {
		if err := w.Update(); err == nil {
			problem = ""
		} else {
			if err.Error() != problem {
				problem = err.Error()
				log.Printf("map: %s: %v", w.ID, err)
			}
			// Tiles from before are still worth showing
			if len(w.idx.Tiles) == 0 || len(w.idx.Regions) == 0 {
				w.setState(StateError, 0)
			} else {
				w.setState(StateReady, 1)
			}
		}
		select {
		case <-stop:
			return
		case <-time.After(poll):
		}
	}
}

func (w *World) setState(state State, progress float64) {
	w.mu.Lock()
	changed := w.state != state || progress-w.progress >= 0.01 || progress < w.progress
	if changed {
		w.state, w.progress = state, progress
	}
	w.mu.Unlock()
	if changed && w.notify != nil {
		w.notify(w, nil)
	}
}

// Update brings the tiles in line with the region files. It is called again and again, and picks up where a failed call left off.
func (w *World) Update() error {
	if w.idx.Tiles == nil {
		if err := w.openCache(); err != nil {
			return err
		}
	}
	files, err := listRegions(w.dir)
	if os.IsNotExist(err) {
		return errors.New("the world folder does not exist")
	}
	if err != nil {
		return err
	}
	if len(files) == 0 {
		// Could also be a volume that isn't mounted, so the tiles stay
		if len(w.idx.Tiles) == 0 {
			w.setState(StateEmpty, 0)
			return nil
		}
		return errors.New("the world folder has no regions any more")
	}
	if len(w.idx.Regions) == 0 {
		err = w.build(files)
	} else {
		err = w.follow(files)
	}
	if err != nil {
		return err
	}
	if len(w.idx.Tiles) == 0 {
		w.setState(StateEmpty, 0)
	} else {
		w.setState(StateReady, 1)
	}
	return nil
}

// cache files

func (w *World) indexPath() string   { return filepath.Join(w.cache, "index.gob") }
func (w *World) journalPath() string { return filepath.Join(w.cache, "journal.gob") }

func (w *World) tilePath(k tileKey) string {
	return filepath.Join(w.cache, fmt.Sprint(k.Level), fmt.Sprintf("%d.%d.gz", k.X, k.Z))
}

func (w *World) openCache() error {
	idx := index{}
	if err := readGob(w.indexPath(), &idx); err != nil && !os.IsNotExist(err) {
		log.Printf("map: %s: starting without the cache: %v", w.ID, err)
	}
	usable := idx.Key == w.key() && len(idx.Tiles) > 0
	for k := range idx.Tiles {
		if _, err := os.Stat(w.tilePath(k)); err != nil {
			usable = false
			break
		}
	}
	if !usable {
		if err := w.clearCache(); err != nil {
			return fmt.Errorf("cache folder: %w", err)
		}
		idx = index{Key: w.key(), Regions: map[pos]*regionRecord{}, Tiles: map[tileKey]tileInfo{}}
	}
	w.idx = idx
	w.publish(nil)
	return nil
}

// clearCache removes only what this program writes, in case the folder is shared with something else
func (w *World) clearCache() error {
	for _, p := range []string{w.indexPath(), w.journalPath()} {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	for level := 0; level <= maxLevel; level++ {
		dir := filepath.Join(w.cache, fmt.Sprint(level))
		if err := os.RemoveAll(dir); err != nil {
			return err
		}
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	return nil
}

func readGob(path string, v any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return gob.NewDecoder(f).Decode(v)
}

func writeGob(path string, v any) error {
	f, err := os.Create(path + ".tmp")
	if err != nil {
		return err
	}
	err = gob.NewEncoder(f).Encode(v)
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}

// writeTile stores a tile unless it is the same as before. Rewriting would show in the file times that something
// was saved nearby.
func (w *World) writeTile(k tileKey, t *tile) (info tileInfo, exists bool, err error) {
	minY, maxY, exists := t.bounds()
	if !exists {
		if err := os.Remove(w.tilePath(k)); err != nil && !os.IsNotExist(err) {
			return info, false, err
		}
		return info, false, nil
	}
	data, hash := t.encode(k)
	info = tileInfo{uint8(minY), uint8(maxY), hash}
	path := w.tilePath(k)
	if old, err := os.ReadFile(path); err == nil && gzipHash(old) == hash {
		return info, true, nil
	}
	if err := os.WriteFile(path+".tmp", data, 0o644); err != nil {
		return info, false, err
	}
	return info, true, os.Rename(path+".tmp", path)
}

func (w *World) loadTile(k tileKey) (*tile, error) {
	data, err := os.ReadFile(w.tilePath(k))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return decodeTile(data)
}

// publish makes the tiles in the index the public ones
func (w *World) publish(changes []TileChange) {
	tiles := make(map[tileKey]tileInfo, len(w.idx.Tiles))
	for k, v := range w.idx.Tiles {
		tiles[k] = v
	}
	w.mu.Lock()
	w.tiles = tiles
	w.mu.Unlock()
	if len(changes) > 0 && w.notify != nil {
		w.notify(w, changes)
	}
}

// building everything

func (w *World) build(files map[pos]regionFile) error {
	start := time.Now()
	w.setState(StateLoading, 0)

	// Record what is on disk before any of it is used. A chunk that is written later is then found by the first poll, even by
	// tiles that read it as a neighbour.
	records := make(map[pos]*regionRecord, len(files))
	regions := make([]pos, 0, len(files))
	for p := range files {
		records[p] = &regionRecord{}
		regions = append(regions, p)
	}
	sort.Slice(regions, func(i, j int) bool {
		return regions[i].Z < regions[j].Z || regions[i].Z == regions[j].Z && regions[i].X < regions[j].X
	})
	if err := w.parallel(len(regions), nil, func(i int) error {
		_, err := scanRegion(files[regions[i]], records[regions[i]])
		return err
	}); err != nil {
		return err
	}

	var mu sync.Mutex
	add := func(k tileKey, t *tile) error {
		info, exists, err := w.writeTile(k, t)
		if err == nil && exists {
			mu.Lock()
			w.idx.Tiles[k] = info
			mu.Unlock()
		}
		return err
	}
	w.idx.Tiles = map[tileKey]tileInfo{}
	err := w.parallel(len(regions), func(done float64) { w.setState(StateLoading, done*0.85) }, func(i int) error {
		return w.buildRegion(regions[i], files, records[regions[i]], add)
	})
	if err != nil {
		return err
	}

	for level := 1; level <= maxLevel; level++ {
		seen := map[tileKey]bool{}
		var keys []tileKey
		for k := range w.idx.Tiles {
			parent := tileKey{level, floorDiv(k.X, 2), floorDiv(k.Z, 2)}
			if k.Level == level-1 && !seen[parent] {
				seen[parent] = true
				keys = append(keys, parent)
			}
		}
		// Neighbours after each other, since they share children
		sort.Slice(keys, func(i, j int) bool {
			return keys[i].X < keys[j].X || keys[i].X == keys[j].X && keys[i].Z < keys[j].Z
		})
		cache := newTileCache(256, w.loadTile)
		if err := w.parallel(len(keys), nil, func(i int) error {
			t, err := coarseTile(keys[i], cache.get)
			if err != nil {
				return err
			}
			return add(keys[i], t)
		}); err != nil {
			return err
		}
		w.setState(StateLoading, 0.85+0.15*float64(level)/maxLevel)
	}

	w.idx.Regions = records
	if err := writeGob(w.indexPath(), &w.idx); err != nil {
		return err
	}
	w.publish(nil)
	log.Printf("map: %s: built %d tiles from %d regions in %.1fs", w.ID, len(w.idx.Tiles), len(files), time.Since(start).Seconds())
	return nil
}

// buildRegion makes the level 0 tiles of a region, a row at a time so that few chunks are in memory
func (w *World) buildRegion(r pos, files map[pos]regionFile, record *regionRecord, add func(tileKey, *tile) error) error {
	raw, err := os.ReadFile(files[r].path)
	if err != nil {
		return err
	}
	ring := w.ring()
	corner := pos{r.X * regionChunks, r.Z * regionChunks}
	chunks := map[pos]*chunk{}
	get := func(p pos) (*chunk, error) {
		if c, ok := chunks[p]; ok {
			return c, nil
		}
		var c *chunk
		var err error
		if (pos{floorDiv(p.X, regionChunks), floorDiv(p.Z, regionChunks)}) == r {
			lx, lz := p.X-corner.X, p.Z-corner.Z
			var body []byte
			if body, err = payload(readFrom(raw), lx, lz); err == nil && body != nil {
				c, err = decodeChunk(body, p.X, p.Z)
				rec := &record.Chunks[lx+lz*regionChunks]
				if c != nil && rec.Payload == payloadCRC(body) {
					rec.Content = c.hash()
				}
			}
		} else if f, ok := files[pos{floorDiv(p.X, regionChunks), floorDiv(p.Z, regionChunks)}]; ok {
			c, err = readChunk(f.path, p.X, p.Z)
		}
		if errors.Is(err, errDamaged) {
			// Nothing better to show yet. The poll tries it again, because its content hash is still unknown.
			w.warn(p, err)
			err = nil
		}
		chunks[p] = c
		return c, err
	}

	for row := 0; row < regionChunks; row += tileChunks {
		a, err := newArea(pos{corner.X - ring, corner.Z + row - ring}, regionChunks+2*ring, tileChunks+2*ring, w.cut, get)
		if err != nil {
			return err
		}
		for x := 0; x < regionChunks; x += tileChunks {
			k := tileKey{0, (corner.X + x) / tileChunks, (corner.Z + row) / tileChunks}
			if !a.anyChunk(k) {
				continue
			}
			if err := add(k, tileFromArea(a, k.X, k.Z)); err != nil {
				return err
			}
		}
		for p := range chunks {
			if p.Z < corner.Z+row+tileChunks-ring {
				delete(chunks, p)
			}
		}
	}
	return nil
}

func (a *area) anyChunk(k tileKey) bool {
	for x := 0; x < tileChunks; x++ {
		for z := 0; z < tileChunks; z++ {
			if a.hasChunk((k.X*tileChunks+x-a.corner.X)*16, (k.Z*tileChunks+z-a.corner.Z)*16) {
				return true
			}
		}
	}
	return false
}

func (w *World) warn(p pos, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.warned[p] {
		w.warned[p] = true
		log.Printf("map: %s: chunk %d, %d: %v", w.ID, p.X, p.Z, err)
	}
}

// parallel runs n jobs on the workers and returns the first error
func (w *World) parallel(n int, progress func(float64), job func(int) error) error {
	var mu sync.Mutex
	var wg sync.WaitGroup
	var first error
	next, done := 0, 0
	for range min(w.workers, n) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				if next >= n || first != nil {
					mu.Unlock()
					return
				}
				i := next
				next++
				mu.Unlock()
				err := job(i)
				mu.Lock()
				if err != nil && first == nil {
					first = err
				}
				done++
				p := float64(done) / float64(n)
				mu.Unlock()
				if progress != nil {
					progress(p)
				}
			}
		}()
	}
	wg.Wait()
	return first
}

// following changes

// scanRegion compares a region with its record and brings the record up to date. It returns the chunks whose
// payload is different; their content hash is left for the caller.
func scanRegion(f regionFile, record *regionRecord) ([]pos, error) {
	// The times were taken before reading, so a write during the read is seen at the next poll
	raw, err := os.ReadFile(f.path)
	if err != nil {
		return nil, err
	}
	record.Size, record.MTime = f.size, f.mtime.UnixNano()
	if time.Since(f.mtime) < 3*time.Second {
		record.MTime = 0 // some kernels have coarse timestamps: look again next time
	}
	var changed []pos
	for z := 0; z < regionChunks; z++ {
		for x := 0; x < regionChunks; x++ {
			rec := &record.Chunks[x+z*regionChunks]
			body, err := payload(readFrom(raw), x, z)
			crc := uint32(0)
			if err != nil {
				crc = math.MaxUint32 // unreadable
			} else if body != nil {
				crc = payloadCRC(body)
			}
			if crc != rec.Payload || crc != 0 && rec.Content == 0 {
				rec.Payload = crc
				changed = append(changed, pos{x, z})
			}
		}
	}
	return changed, nil
}

func (w *World) follow(files map[pos]regionFile) error {
	ring := w.ring()
	mark := func(c pos) {
		for x := floorDiv(c.X-ring, tileChunks); x <= floorDiv(c.X+ring, tileChunks); x++ {
			for z := floorDiv(c.Z-ring, tileChunks); z <= floorDiv(c.Z+ring, tileChunks); z++ {
				w.pending[tileKey{0, x, z}] = true
			}
		}
	}

	// Tiles that were being replaced when the program stopped. Those above them may be out of date although these look right.
	var journal []tileKey
	if err := readGob(w.journalPath(), &journal); err != nil && !os.IsNotExist(err) {
		return err
	}
	forced := len(journal) > 0
	for _, k := range journal {
		w.pending[k] = true
	}

	touched := false
	var problem error // with one region; the others go on
	retry := map[*regionRecord]bool{}
	for p, f := range files {
		record := w.idx.Regions[p]
		if record == nil {
			record = &regionRecord{}
			w.idx.Regions[p] = record
		} else if record.Size == f.size && record.MTime == f.mtime.UnixNano() {
			continue
		}
		changed, err := scanRegion(f, record)
		if err != nil {
			problem = err
			continue
		}
		touched = true
		for _, l := range changed {
			c := pos{p.X*regionChunks + l.X, p.Z*regionChunks + l.Z}
			rec := &record.Chunks[l.X+l.Z*regionChunks]
			if rec.Payload == 0 {
				rec.Content = 0
				mark(c)
				continue
			}
			data, err := readChunk(f.path, c.X, c.Z)
			if err != nil || data == nil {
				// Being written, most likely. Keep the old tiles and look again at the next poll.
				if err != nil {
					w.warn(c, err)
				}
				rec.Payload = math.MaxUint32
				retry[record] = true
				continue
			}
			w.mu.Lock()
			delete(w.warned, c)
			w.mu.Unlock()
			if h := data.hash(); h != rec.Content {
				rec.Content = h
				mark(c)
			}
		}
	}
	for p, record := range w.idx.Regions {
		if _, ok := files[p]; ok {
			continue
		}
		touched = true
		for i, rec := range record.Chunks {
			if rec.Payload != 0 {
				mark(pos{p.X*regionChunks + i%regionChunks, p.Z*regionChunks + i/regionChunks})
			}
		}
		delete(w.idx.Regions, p)
	}
	for record := range retry {
		record.MTime = 0
	}

	if len(w.pending) > 0 {
		if err := w.rebuild(maps.Clone(w.pending), forced); err != nil {
			return err
		}
		clear(w.pending)
	} else if touched {
		if err := writeGob(w.indexPath(), &w.idx); err != nil {
			return err
		}
	}
	return problem
}

// rebuild replaces the given level 0 tiles and everything above them that changes. With forced the levels above are rebuilt
// even if the tiles below look the same.
func (w *World) rebuild(dirty map[tileKey]bool, forced bool) error {
	journal := make([]tileKey, 0, len(dirty))
	for k := range dirty {
		journal = append(journal, k)
	}
	if err := writeGob(w.journalPath(), journal); err != nil {
		return err
	}

	var changes []TileChange
	var later []tileKey
	read := map[pos]bool{} // damaged chunks met in this rebuild
	for level := 0; level <= maxLevel; level++ {
		keys := make([]tileKey, 0, len(dirty))
		for k := range dirty {
			keys = append(keys, k)
		}
		var mu sync.Mutex
		next := map[tileKey]bool{}
		cache := newTileCache(256, w.loadTile)
		err := w.parallel(len(keys), nil, func(i int) error {
			k := keys[i]
			t, err := w.makeTile(k, cache, func(p pos) bool {
				mu.Lock()
				defer mu.Unlock()
				if !read[p] {
					read[p] = true
					w.damaged[p]++
				}
				if w.damaged[p] <= damagedPolls {
					return false
				}
				// It is drawn as missing from now on, so it has to count as a change when it comes back as it was
				if r := w.idx.Regions[pos{floorDiv(p.X, regionChunks), floorDiv(p.Z, regionChunks)}]; r != nil {
					r.Chunks[p.X&(regionChunks-1)+(p.Z&(regionChunks-1))*regionChunks].Content = 0
				}
				return true
			})
			if errors.Is(err, errDamaged) {
				// Keep the old tile and try again at the next poll
				mu.Lock()
				later = append(later, k)
				mu.Unlock()
				return nil
			}
			if err != nil {
				return err
			}
			info, exists, err := w.writeTile(k, t)
			if err != nil {
				return err
			}
			mu.Lock()
			defer mu.Unlock()
			old, had := w.idx.Tiles[k]
			if exists {
				w.idx.Tiles[k] = info
			} else {
				delete(w.idx.Tiles, k)
			}
			if exists != had || info != old {
				changes = append(changes, TileChange{k, info, !exists})
			} else if !forced {
				return nil
			}
			// The tile is in its parent, and its edge is in the border of the parent's neighbours
			px, pz := floorDiv(k.X, 2), floorDiv(k.Z, 2)
			for _, x := range []int{px, px - 1 + 2*(k.X&1)} {
				for _, z := range []int{pz, pz - 1 + 2*(k.Z&1)} {
					next[tileKey{level + 1, x, z}] = true
				}
			}
			return nil
		})
		if err != nil {
			// The journal stays, so the next poll starts over
			w.publish(changes)
			return err
		}
		dirty = next
	}

	if err := writeGob(w.indexPath(), &w.idx); err != nil {
		return err
	}
	for p := range w.damaged {
		if !read[p] {
			delete(w.damaged, p)
		}
	}
	var err error
	if len(later) > 0 {
		err = writeGob(w.journalPath(), later)
	} else {
		err = os.Remove(w.journalPath())
	}
	if err != nil {
		return err
	}
	w.publish(changes)
	if len(changes) > 0 {
		log.Printf("map: %s: %d tiles changed", w.ID, len(changes))
	}
	return nil
}

func (w *World) makeTile(k tileKey, cache *tileCache, giveUp func(pos) bool) (*tile, error) {
	if k.Level > 0 {
		return coarseTile(k, cache.get)
	}
	ring := w.ring()
	corner := pos{k.X*tileChunks - ring, k.Z*tileChunks - ring}
	files, err := listRegions(w.dir)
	if err != nil {
		return nil, err
	}
	a, err := newArea(corner, tileChunks+2*ring, tileChunks+2*ring, w.cut, func(p pos) (*chunk, error) {
		f, ok := files[pos{floorDiv(p.X, regionChunks), floorDiv(p.Z, regionChunks)}]
		if !ok {
			return nil, nil
		}
		c, err := readChunk(f.path, p.X, p.Z)
		if errors.Is(err, errDamaged) {
			w.warn(p, err)
			if giveUp(p) {
				return nil, nil
			}
		}
		return c, err
	})
	if err != nil {
		return nil, err
	}
	return tileFromArea(a, k.X, k.Z), nil
}

// tileCache shares decoded tiles between the workers that build a level
type tileCache struct {
	mu    sync.Mutex
	limit int
	load  func(tileKey) (*tile, error)
	tiles map[tileKey]*tile
	order []tileKey
}

func newTileCache(limit int, load func(tileKey) (*tile, error)) *tileCache {
	return &tileCache{limit: limit, load: load, tiles: map[tileKey]*tile{}}
}

func (c *tileCache) get(k tileKey) (*tile, error) {
	c.mu.Lock()
	t, ok := c.tiles[k]
	c.mu.Unlock()
	if ok {
		return t, nil
	}
	t, err := c.load(k)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.tiles[k]; !ok {
		c.tiles[k] = t
		c.order = append(c.order, k)
		if len(c.order) > c.limit {
			delete(c.tiles, c.order[0])
			c.order = c.order[1:]
		}
	}
	return t, nil
}
