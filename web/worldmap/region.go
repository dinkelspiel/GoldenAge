package worldmap

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"hash/fnv"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"
)

const (
	height       = 128
	chunkCells   = 16 * 16 * height
	regionChunks = 32
	sectorSize   = 4096
)

type pos struct{ X, Z int }

// chunk is one 16x16x128 piece of world. The index of a cell is x*2048 + z*128 + y.
type chunk struct {
	blocks [chunkCells]uint8
	data   [chunkCells / 2]uint8
	sky    [chunkCells / 2]uint8
}

func (c *chunk) hash() uint64 {
	h := fnv.New64a()
	h.Write(c.blocks[:])
	h.Write(c.data[:])
	h.Write(c.sky[:])
	return h.Sum64() | 1 // 0 means unknown
}

var errDamaged = errors.New("damaged chunk")

var regionName = regexp.MustCompile(`^r\.(-?\d+)\.(-?\d+)\.mcr$`)

type regionFile struct {
	path  string
	size  int64
	mtime time.Time
}

// listRegions finds the region files of a world folder, which is either the region folder or its parent
func listRegions(dir string) (map[pos]regionFile, error) {
	if info, err := os.Stat(filepath.Join(dir, "region")); err == nil && info.IsDir() {
		dir = filepath.Join(dir, "region")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	regions := map[pos]regionFile{}
	for _, entry := range entries {
		m := regionName.FindStringSubmatch(entry.Name())
		if m == nil {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return nil, err
		}
		x, errX := strconv.Atoi(m[1])
		z, errZ := strconv.Atoi(m[2])
		if errX != nil || errZ != nil || info.Size() < 2*sectorSize {
			continue
		}
		regions[pos{x, z}] = regionFile{filepath.Join(dir, entry.Name()), info.Size(), info.ModTime()}
	}
	return regions, nil
}

// payload returns the compressed bytes of a chunk, nil if it was never generated. The server rewrites regions in place, so
// no offset or length can be trusted.
func payload(read func(off, n int) []byte, x, z int) ([]byte, error) {
	header := read((x+z*regionChunks)*4, 4)
	if header == nil {
		return nil, errDamaged
	}
	location := binary.BigEndian.Uint32(header)
	if location == 0 {
		return nil, nil
	}
	offset, sectors := int(location>>8)*sectorSize, int(location&255)
	prefix := read(offset, 5)
	if offset < 2*sectorSize || prefix == nil {
		return nil, errDamaged
	}
	length := int(binary.BigEndian.Uint32(prefix))
	if length < 2 || length+4 > sectors*sectorSize {
		return nil, errDamaged
	}
	body := read(offset+4, length)
	if body == nil {
		return nil, errDamaged
	}
	return body, nil
}

func readFrom(raw []byte) func(off, n int) []byte {
	return func(off, n int) []byte {
		if off < 0 || off+n > len(raw) {
			return nil
		}
		return raw[off : off+n]
	}
}

func readChunk(path string, cx, cz int) (*chunk, error) {
	f, err := os.Open(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	body, err := payload(func(off, n int) []byte {
		b := make([]byte, n)
		if _, err := f.ReadAt(b, int64(off)); err != nil {
			return nil
		}
		return b
	}, cx&31, cz&31)
	if body == nil || err != nil {
		return nil, err
	}
	return decodeChunk(body, cx, cz)
}

func decodeChunk(body []byte, cx, cz int) (*chunk, error) {
	var r io.Reader
	var err error
	switch body[0] {
	case 1:
		r, err = gzip.NewReader(bytes.NewReader(body[1:]))
	case 2:
		r, err = zlib.NewReader(bytes.NewReader(body[1:]))
	default:
		err = fmt.Errorf("compression %d", body[0])
	}
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errDamaged, err)
	}
	raw, err := io.ReadAll(io.LimitReader(r, 16<<20))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errDamaged, err)
	}

	c := &chunk{}
	var x, z int32
	found := 0
	p := nbtReader{b: raw}
	p.walk(func(name string, kind uint8, value []byte) {
		take := func(dst []uint8) {
			if kind == 7 && len(value) == len(dst) {
				copy(dst, value)
				found++
			}
		}
		switch name {
		case ".Level.Blocks":
			take(c.blocks[:])
		case ".Level.Data":
			take(c.data[:])
		case ".Level.SkyLight":
			take(c.sky[:])
		case ".Level.xPos", ".Level.zPos":
			if kind != 3 {
				return
			}
			found++
			if name == ".Level.xPos" {
				x = int32(binary.BigEndian.Uint32(value))
			} else {
				z = int32(binary.BigEndian.Uint32(value))
			}
		}
	})
	if p.bad || found != 5 {
		return nil, fmt.Errorf("%w: incomplete", errDamaged)
	}
	// While sectors are being moved, a location can point at another chunk
	if int(x) != cx || int(z) != cz {
		return nil, fmt.Errorf("%w: wrong position", errDamaged)
	}
	return c, nil
}

// nbtReader walks a tag tree and reports the leaves
type nbtReader struct {
	b   []byte
	bad bool
}

func (p *nbtReader) take(n int) []byte {
	if p.bad || n < 0 || n > len(p.b) {
		p.bad = true
		return nil
	}
	v := p.b[:n]
	p.b = p.b[n:]
	return v
}

func (p *nbtReader) uint(n int) int {
	v := 0
	for _, b := range p.take(n) {
		v = v<<8 | int(b)
	}
	if n == 4 {
		return int(int32(v))
	}
	return v
}

func (p *nbtReader) walk(visit func(path string, kind uint8, value []byte)) {
	if p.uint(1) != 10 {
		p.bad = true
		return
	}
	p.take(p.uint(2))
	p.tag("", 10, 0, visit)
}

func (p *nbtReader) tag(path string, kind uint8, depth int, visit func(string, uint8, []byte)) {
	if depth > 32 {
		p.bad = true
	}
	if p.bad {
		return
	}
	switch kind {
	case 1, 2, 3, 4, 5, 6:
		if v := p.take([]int{0, 1, 2, 4, 8, 4, 8}[kind]); !p.bad {
			visit(path, kind, v)
		}
	case 7:
		if v := p.take(p.uint(4)); !p.bad {
			visit(path, kind, v)
		}
	case 8:
		if v := p.take(p.uint(2)); !p.bad {
			visit(path, kind, v)
		}
	case 9:
		item := uint8(p.uint(1))
		n := p.uint(4)
		if item == 0 && n > 0 {
			p.bad = true
		}
		for i := 0; i < n && !p.bad; i++ {
			p.tag(path+"[]", item, depth+1, visit)
		}
	case 10:
		for !p.bad {
			child := uint8(p.uint(1))
			if child == 0 {
				return
			}
			name := string(p.take(p.uint(2)))
			p.tag(path+"."+name, child, depth+1, visit)
		}
	default:
		p.bad = true
	}
}

func payloadCRC(body []byte) uint32 {
	if crc := crc32.ChecksumIEEE(body); crc != 0 {
		return crc
	}
	return 1 // 0 means that there is no chunk
}

// readSpawn returns the spawn point out of level.dat, and nothing else: the file also holds the seed
func readSpawn(dir string) *[3]int {
	f, err := os.Open(filepath.Join(dir, "level.dat"))
	if err != nil {
		return nil
	}
	defer f.Close()
	r, err := gzip.NewReader(f)
	if err != nil {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(r, 16<<20))
	if err != nil {
		return nil
	}
	spawn, found := [3]int{}, 0
	p := nbtReader{b: raw}
	p.walk(func(name string, kind uint8, value []byte) {
		for i, axis := range []string{"X", "Y", "Z"} {
			if name == ".Data.Spawn"+axis && kind == 3 {
				spawn[i] = int(int32(binary.BigEndian.Uint32(value)))
				found++
			}
		}
	})
	if found != 3 {
		return nil
	}
	return &spawn
}
