package worldmap

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
)

const (
	formatVersion = 1
	tileCells     = 64
	tileSpan      = tileCells + 2 // with the border
	tileColumns   = tileSpan * tileSpan
	maxLevel      = 5
	auxVoid       = 255
	tileChunks    = tileCells / 16
)

type tileKey struct{ Level, X, Z int }

// tile holds columns as runs of equal cells, see docs/MAP.md
type tile struct {
	counts  []uint8
	lengths []uint8
	ids     []uint8
	aux     []uint8
	open    bool  // a column has been started
	starts  []int // first run of each column, filled when decoding
}

func (t *tile) addRun(n int, id, aux uint8) {
	last := len(t.ids) - 1
	if t.open && t.ids[last] == id && t.aux[last] == aux {
		t.lengths[last] += uint8(n)
		return
	}
	if !t.open {
		t.counts = append(t.counts, 0)
		t.open = true
	}
	t.counts[len(t.counts)-1]++
	t.lengths = append(t.lengths, uint8(n))
	t.ids = append(t.ids, id)
	t.aux = append(t.aux, aux)
}

func (t *tile) endColumn() { t.open = false }

// index of a column, x and z from -1 to 64
func columnIndex(x, z int) int { return (x+1)*tileSpan + z + 1 }

func (t *tile) isVoid(i int) bool {
	s := t.starts[i]
	return t.ids[s] == idAir && t.aux[s] == auxVoid
}

func (t *tile) copyColumn(from *tile, i int) {
	s, n := from.starts[i], int(from.counts[i])
	t.counts = append(t.counts, uint8(n))
	t.lengths = append(t.lengths, from.lengths[s:s+n]...)
	t.ids = append(t.ids, from.ids[s:s+n]...)
	t.aux = append(t.aux, from.aux[s:s+n]...)
}

func (t *tile) addVoid() {
	t.addRun(height, idAir, auxVoid)
	t.endColumn()
}

func (t *tile) index() {
	t.starts = make([]int, len(t.counts))
	sum := 0
	for i, n := range t.counts {
		t.starts[i] = sum
		sum += int(n)
	}
}

// bounds returns the lowest and highest block, and whether the tile has any ground of its own, border not counted
func (t *tile) bounds() (minY, maxY int, exists bool) {
	minY = height
	for x := 0; x < tileCells; x++ {
		for z := 0; z < tileCells; z++ {
			i := columnIndex(x, z)
			if t.isVoid(i) {
				continue
			}
			exists = true
			y := 0
			for r := t.starts[i]; r < t.starts[i]+int(t.counts[i]); r++ {
				if t.ids[r] != idAir {
					minY = min(minY, y)
					maxY = max(maxY, y+int(t.lengths[r])-1)
				}
				y += int(t.lengths[r])
			}
		}
	}
	return min(minY, maxY), maxY, exists
}

// encode returns the gzipped tile and its hash
func (t *tile) encode(key tileKey) ([]byte, uint32) {
	raw := make([]byte, 0, 6+len(t.counts)+3*len(t.ids))
	raw = append(raw, formatVersion, uint8(key.Level))
	raw = binary.LittleEndian.AppendUint16(raw, uint16(key.X))
	raw = binary.LittleEndian.AppendUint16(raw, uint16(key.Z))
	raw = append(raw, t.counts...)
	raw = append(raw, t.lengths...)
	raw = append(raw, t.ids...)
	raw = append(raw, t.aux...)
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	w.Write(raw)
	w.Close()
	return buf.Bytes(), crc32.ChecksumIEEE(raw)
}

// gzipHash reads the hash of a tile from the end of its file: gzip stores the CRC-32 of the content there
func gzipHash(b []byte) uint32 {
	if len(b) < 18 {
		return 0
	}
	return binary.LittleEndian.Uint32(b[len(b)-8:])
}

var errTile = errors.New("invalid tile")

func decodeTile(b []byte) (*tile, error) {
	r, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	if len(raw) < 6+tileColumns || raw[0] != formatVersion || (len(raw)-6-tileColumns)%3 != 0 {
		return nil, errTile
	}
	runs := (len(raw) - 6 - tileColumns) / 3
	t := &tile{counts: raw[6 : 6+tileColumns]}
	rest := raw[6+tileColumns:]
	t.lengths, t.ids, t.aux = rest[:runs], rest[runs:2*runs], rest[2*runs:]
	t.index()
	if last := tileColumns - 1; t.starts[last]+int(t.counts[last]) != runs {
		return nil, errTile
	}
	return t, nil
}

// tileFromArea cuts a level 0 tile out of an area that reaches at least two blocks past it
func tileFromArea(a *area, x, z int) *tile {
	t := &tile{}
	x0, z0 := x*tileCells-a.corner.X*16, z*tileCells-a.corner.Z*16
	for cx := -1; cx <= tileCells; cx++ {
		for cz := -1; cz <= tileCells; cz++ {
			a.appendColumn(t, x0+cx, z0+cz)
		}
	}
	t.index()
	return t
}

// coarseTile builds a tile from the level below. Every column is one of the four it covers, unchanged.
func coarseTile(key tileKey, get func(tileKey) (*tile, error)) (*tile, error) {
	t := &tile{}
	// The child nearest the middle of the cell. The level below did the same, so the sampled spot stays central.
	near := key.Level & 1
	order := [4]pos{{near, near}, {near, 1 - near}, {1 - near, near}, {1 - near, 1 - near}}
	var children [4][4]*tile
	for i := range children {
		for j := range children[i] {
			child, err := get(tileKey{key.Level - 1, 2*key.X - 1 + i, 2*key.Z - 1 + j})
			if err != nil {
				return nil, err
			}
			children[i][j] = child
		}
	}
	for cx := -1; cx <= tileCells; cx++ {
	column:
		for cz := -1; cz <= tileCells; cz++ {
			for _, o := range order {
				// From the corner of the first child, which lies one tile before this one
				x, z := 2*cx+o.X+tileCells, 2*cz+o.Z+tileCells
				child := children[x/tileCells][z/tileCells]
				if child == nil {
					continue
				}
				if i := columnIndex(x%tileCells, z%tileCells); !child.isVoid(i) {
					t.copyColumn(child, i)
					continue column
				}
			}
			t.addVoid()
		}
	}
	t.index()
	return t, nil
}

func floorDiv(a, b int) int {
	if a < 0 {
		return -((-a + b - 1) / b)
	}
	return a / b
}
