package worldmap

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// testWorld is a world made of invented chunks. Real ones hold players' buried ores and must not end up in this repository.
type testWorld map[pos]*chunk

func (w testWorld) set(x, y, z int, id uint8, meta ...uint8) {
	c := w[pos{floorDiv(x, 16), floorDiv(z, 16)}]
	i := (x&15)*2048 + (z&15)*128 + y
	c.blocks[i] = id
	if len(meta) > 0 {
		c.setNibble(c.data[:], i, meta[0])
	}
}

func (w testWorld) get(x, y, z int) uint8 {
	c := w[pos{floorDiv(x, 16), floorDiv(z, 16)}]
	if c == nil {
		return 0
	}
	return c.blocks[(x&15)*2048+(z&15)*128+y]
}

func (w testWorld) fill(x0, y0, z0, x1, y1, z1 int, id uint8) {
	for x := x0; x <= x1; x++ {
		for y := y0; y <= y1; y++ {
			for z := z0; z <= z1; z++ {
				w.set(x, y, z, id)
			}
		}
	}
}

func (*chunk) setNibble(a []uint8, i int, v uint8) {
	if i%2 == 0 {
		a[i/2] = a[i/2]&0xf0 | v
	} else {
		a[i/2] = a[i/2]&0x0f | v<<4
	}
}

// flatWorld is stone up to y=59, dirt to 62 and grass at 63
func flatWorld(chunks ...pos) testWorld {
	w := testWorld{}
	for _, p := range chunks {
		w[p] = &chunk{}
		x, z := p.X*16, p.Z*16
		w.fill(x, 0, z, x+15, 0, z+15, 7)
		w.fill(x, 1, z, x+15, 59, z+15, 1)
		w.fill(x, 60, z, x+15, 62, z+15, 3)
		w.fill(x, 63, z, x+15, 63, z+15, 2)
	}
	return w
}

func square(from, to int) (chunks []pos) {
	for x := from; x <= to; x++ {
		for z := from; z <= to; z++ {
			chunks = append(chunks, pos{x, z})
		}
	}
	return chunks
}

// light stores sky light the way the server does: straight down, dimmed by what is in the way, and spreading sideways
func (w testWorld) light() testWorld {
	levels := map[pos]*[chunkCells]uint8{}
	for p := range w {
		levels[p] = &[chunkCells]uint8{}
	}
	type spot struct {
		p pos
		i int
	}
	var queue []spot
	push := func(p pos, i, l int) {
		if levels[p] != nil && l > int(levels[p][i]) {
			levels[p][i] = uint8(l)
			queue = append(queue, spot{p, i})
		}
	}
	for p, c := range w {
		for col := 0; col < chunkCells; col += height {
			for y := height - 1; y >= 0 && opacity[c.blocks[col+y]] == 0; y-- {
				push(p, col+y, 15)
			}
		}
	}
	for n := 0; n < len(queue); n++ {
		p, i := queue[n].p, queue[n].i
		l := int(levels[p][i])
		x, z, y := i/2048, i/128%16, i%128
		visit := func(p pos, i int) {
			if c := w[p]; c != nil {
				push(p, i, l-max(1, int(opacity[c.blocks[i]])))
			}
		}
		if y > 0 {
			visit(p, i-1)
		}
		if y < height-1 {
			visit(p, i+1)
		}
		for _, d := range sides {
			nx, nz := x+d.X, z+d.Z
			visit(pos{p.X + floorDiv(nx, 16), p.Z + floorDiv(nz, 16)}, (nx&15)*2048+(nz&15)*128+y)
		}
	}
	for p, c := range w {
		clear(c.sky[:])
		for i, l := range levels[p] {
			c.setNibble(c.sky[:], i, l)
		}
	}
	return w
}

func (w testWorld) reader() func(pos) (*chunk, error) {
	return func(p pos) (*chunk, error) { return w[p], nil }
}

func encodeChunk(p pos, c *chunk) []byte {
	var b bytes.Buffer
	name := func(kind uint8, s string) {
		b.WriteByte(kind)
		binary.Write(&b, binary.BigEndian, uint16(len(s)))
		b.WriteString(s)
	}
	array := func(s string, v []uint8) {
		name(7, s)
		binary.Write(&b, binary.BigEndian, uint32(len(v)))
		b.Write(v)
	}
	name(10, "")
	name(10, "Level")
	name(9, "Entities") // a list of compounds, to be skipped
	b.WriteByte(10)
	binary.Write(&b, binary.BigEndian, uint32(1))
	name(8, "id")
	binary.Write(&b, binary.BigEndian, uint16(3))
	b.WriteString("Pig")
	b.WriteByte(0)
	array("Blocks", c.blocks[:])
	array("Data", c.data[:])
	array("SkyLight", c.sky[:])
	name(4, "LastUpdate")
	binary.Write(&b, binary.BigEndian, time.Now().UnixNano())
	name(3, "xPos")
	binary.Write(&b, binary.BigEndian, int32(p.X))
	name(3, "zPos")
	binary.Write(&b, binary.BigEndian, int32(p.Z))
	b.Write([]byte{0, 0})

	var out bytes.Buffer
	out.WriteByte(2)
	z := zlib.NewWriter(&out)
	z.Write(b.Bytes())
	z.Close()
	return out.Bytes()
}

// save writes region files. broken replaces the stored bytes of a chunk.
func (w testWorld) save(t testing.TB, dir string, broken map[pos][]byte) {
	t.Helper()
	regions := map[pos][]byte{}
	for p, c := range w {
		r := pos{floorDiv(p.X, 32), floorDiv(p.Z, 32)}
		file := regions[r]
		if file == nil {
			file = make([]byte, 2*sectorSize)
		}
		body := encodeChunk(p, c)
		if b, ok := broken[p]; ok {
			body = b
		}
		sectors := (len(body) + 4 + sectorSize - 1) / sectorSize
		i := ((p.X & 31) + (p.Z&31)*32) * 4
		binary.BigEndian.PutUint32(file[i:], uint32(len(file)/sectorSize<<8|sectors))
		data := make([]byte, sectors*sectorSize)
		binary.BigEndian.PutUint32(data, uint32(len(body)))
		copy(data[4:], body)
		regions[r] = append(file, data...)
	}
	if err := os.MkdirAll(filepath.Join(dir, "region"), 0o755); err != nil {
		t.Fatal(err)
	}
	for r, file := range regions {
		if err := os.WriteFile(filepath.Join(dir, "region", fmt.Sprintf("r.%d.%d.mcr", r.X, r.Z)), file, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

type cell struct{ id, aux uint8 }

func (c cell) hidden() bool { return c == cell{} }

// expand returns what a tile says about a column in the tile's own coordinates
func (t *tile) expand(x, z int) []cell {
	var cells []cell
	i := columnIndex(x, z)
	for r := t.starts[i]; r < t.starts[i]+int(t.counts[i]); r++ {
		for range t.lengths[r] {
			cells = append(cells, cell{t.ids[r], t.aux[r]})
		}
	}
	return cells
}

func tileOf(t testing.TB, w testWorld, cut, x, z int) *tile {
	t.Helper()
	a, err := newArea(pos{x*4 - 2, z*4 - 2}, 8, 8, cut, w.reader())
	if err != nil {
		t.Fatal(err)
	}
	return tileFromArea(a, x, z)
}
