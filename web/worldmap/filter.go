package worldmap

const openSky = 15

// area is a rectangle of chunks with the light that decides what is public. Cells are indexed (x*depth + z)*128 + y, in
// blocks from the area's corner.
type area struct {
	corner       pos // in chunks
	width, depth int // in blocks
	blocks       []uint8
	meta         []uint8
	light        []uint8 // effective light, 0 for opaque blocks
	exists       []bool  // per chunk
	lit          []column
}

// column has a bit for every cell, y=0 lowest
type column [2]uint64

func (c column) or(o column) column { return column{c[0] | o[0], c[1] | o[1]} }

// newArea reads the chunks and works out the light. cut is the height where the nether's roof is taken off, 0 for worlds that
// store their own sky light.
func newArea(corner pos, chunksX, chunksZ, cut int, get func(pos) (*chunk, error)) (*area, error) {
	a := &area{corner: corner, width: chunksX * 16, depth: chunksZ * 16, exists: make([]bool, chunksX*chunksZ)}
	a.blocks = make([]uint8, a.width*a.depth*height)
	a.meta = make([]uint8, len(a.blocks))
	a.light = make([]uint8, len(a.blocks))
	for cx := 0; cx < chunksX; cx++ {
		for cz := 0; cz < chunksZ; cz++ {
			c, err := get(pos{corner.X + cx, corner.Z + cz})
			if err != nil {
				return nil, err
			}
			if c == nil {
				continue
			}
			a.exists[cx*chunksZ+cz] = true
			for x := 0; x < 16; x++ {
				for z := 0; z < 16; z++ {
					from := (x*16 + z) * height
					to := a.at(cx*16+x, cz*16+z)
					copy(a.blocks[to:to+height], c.blocks[from:])
					for y := 0; y < height; y += 2 {
						m, s := c.data[(from+y)/2], c.sky[(from+y)/2]
						a.meta[to+y], a.meta[to+y+1] = m&15, m>>4
						a.light[to+y], a.light[to+y+1] = s&15, s>>4
					}
				}
			}
		}
	}
	if cut > 0 {
		a.cutRoof(cut)
	} else {
		for i, id := range a.blocks {
			if opaque[id] {
				a.light[i] = 0
			}
		}
	}
	a.lightWater()
	a.borrowLight()
	a.markLit()
	return a, nil
}

func (a *area) at(x, z int) int { return (x*a.depth + z) * height }

func (a *area) hasChunk(x, z int) bool {
	return x >= 0 && z >= 0 && x < a.width && z < a.depth && a.exists[(x>>4)*(a.depth>>4)+z>>4]
}

// cutRoof removes everything from the cut up and lets sky light in, spreading as beta does it
func (a *area) cutRoof(cut int) {
	clear(a.light)
	var queue [openSky + 1][]int32
	for x := 0; x < a.width; x++ {
		for z := 0; z < a.depth; z++ {
			if !a.hasChunk(x, z) {
				continue
			}
			col := a.at(x, z)
			clear(a.blocks[col+cut : col+height])
			clear(a.meta[col+cut : col+height])
			for y := height - 1; y >= 0 && opacity[a.blocks[col+y]] == 0; y-- {
				a.light[col+y] = openSky
				if y <= cut {
					queue[openSky] = append(queue[openSky], int32(col+y))
				}
			}
		}
	}
	for level := openSky; level > 1; level-- {
		for i := 0; i < len(queue[level]); i++ {
			cell := int(queue[level][i])
			if int(a.light[cell]) != level {
				continue
			}
			spread := func(n int) {
				o := max(1, int(opacity[a.blocks[n]]))
				if o < level && int(a.light[n]) < level-o {
					a.light[n] = uint8(level - o)
					queue[level-o] = append(queue[level-o], int32(n))
				}
			}
			x, z, y := cell/height/a.depth, cell/height%a.depth, cell%height
			if y > 0 {
				spread(cell - 1)
			}
			if y < height-1 {
				spread(cell + 1)
			}
			for _, d := range sides {
				if a.hasChunk(x+d.X, z+d.Z) {
					spread(a.at(x+d.X, z+d.Z) + y)
				}
			}
		}
	}
}

var sides = [4]pos{{1, 0}, {-1, 0}, {0, 1}, {0, -1}}

// lightWater gives water that is open to the sky light all the way down. The stored light ends at the fifth block.
func (a *area) lightWater() {
	for col := 0; col < len(a.blocks); col += height {
		for i := col + height - 1; i >= col; i-- {
			id := a.blocks[i]
			if opacity[id] == 255 {
				break
			}
			if isWater[id] && a.light[i] == 0 {
				a.light[i] = 1
			}
		}
	}
}

// borrowLight gives slabs, stairs and farmland the light of their brightest neighbour. All neighbours are read before anything
// is written, so light doesn't travel along a row of slabs.
func (a *area) borrowLight() {
	type loan struct {
		cell  int
		light uint8
	}
	var loans []loan
	for x := 0; x < a.width; x++ {
		for z := 0; z < a.depth; z++ {
			col := a.at(x, z)
			for y := 0; y < height; y++ {
				i := col + y
				if !borrowsLight[a.blocks[i]] {
					continue
				}
				best := uint8(0)
				if y > 0 {
					best = a.light[i-1]
				}
				if y < height-1 {
					best = max(best, a.light[i+1])
				} else {
					best = openSky
				}
				for _, d := range sides {
					if a.hasChunk(x+d.X, z+d.Z) {
						best = max(best, a.light[a.at(x+d.X, z+d.Z)+y])
					}
				}
				loans = append(loans, loan{i, best})
			}
		}
	}
	for _, l := range loans {
		a.light[l.cell] = l.light
	}
}

func (a *area) markLit() {
	a.lit = make([]column, a.width*a.depth)
	for i, l := range a.light {
		if l > 0 {
			a.lit[i/height][i%height/64] |= 1 << (i % 64)
		}
	}
}

// appendColumn writes the public content of a column as runs. This is the only way out for world data.
func (a *area) appendColumn(t *tile, x, z int) {
	if !a.hasChunk(x, z) {
		t.addRun(height, idAir, auxVoid)
		t.endColumn()
		return
	}
	lit := func(x, z int) column {
		if !a.hasChunk(x, z) {
			return column{}
		}
		return a.lit[x*a.depth+z]
	}
	own := lit(x, z)
	// A block is public if a neighbour is lit. Above the highest cell is open sky.
	public := column{own[0]<<1 | own[0]>>1 | own[1]<<63, own[1]<<1 | own[1]>>1 | own[0]>>63 | 1<<63}
	for _, d := range sides {
		public = public.or(lit(x+d.X, z+d.Z))
	}

	col := a.at(x, z)
	for y := 0; y < height; y++ {
		id, aux := a.blocks[col+y], uint8(0)
		if id == idAir {
			aux = a.light[col+y]
		} else if public[y/64]&(1<<(y%64)) == 0 {
			id = idAir
		} else {
			aux = a.meta[col+y]&metaMask[id] | a.light[col+y]<<4
		}
		t.addRun(1, id, aux)
	}
	t.endColumn()
}
