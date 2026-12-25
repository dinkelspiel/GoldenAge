package worldmap

import (
	"math/rand"
	"testing"
)

const (
	stone, dirt, water, coal, chest, slab, glass, lava, torch = 1, 3, 9, 16, 54, 44, 20, 11, 50
	leaves, ice, netherrack, glowstone, bedrock, farmland     = 18, 79, 87, 89, 7, 60
)

type want struct {
	name    string
	x, y, z int
	id      uint8
	sent    bool
}

func check(t *testing.T, tl *tile, wants []want) {
	t.Helper()
	for _, w := range wants {
		got := tl.expand(w.x, w.z)[w.y]
		if w.sent && got.id != w.id {
			t.Errorf("%s: block %d should be sent, got %v", w.name, w.id, got)
		}
		if !w.sent && !got.hidden() {
			t.Errorf("%s: should be hidden, got %v", w.name, got)
		}
	}
}

func TestSurfaceAndBuried(t *testing.T) {
	w := flatWorld(square(-2, 5)...)
	w.set(5, 40, 5, coal)
	w.set(20, 62, 20, coal)           // right under the grass
	w.set(8, 64, 8, chest)            // in the open
	w.fill(30, 30, 30, 34, 33, 34, 0) // a dark room
	w.set(32, 30, 32, chest)
	w.set(31, 30, 31, torch)
	tl := tileOf(t, w.light(), 0, 0, 0)
	check(t, tl, []want{
		{"grass", 3, 63, 3, 2, true},
		{"dirt under grass", 3, 62, 3, 0, false},
		{"buried ore", 5, 40, 5, 0, false},
		{"ore under grass", 20, 62, 20, 0, false},
		{"chest in daylight", 8, 64, 8, chest, true},
		{"chest in a dark room", 32, 30, 32, 0, false},
		{"torch in a dark room", 31, 30, 31, 0, false},
		{"wall of a dark room", 29, 31, 32, 0, false},
		{"dark air", 33, 31, 33, 0, false},
	})
	if got := tl.expand(3, 3)[64]; got != (cell{0, 15}) {
		t.Errorf("air above the ground is %v", got)
	}
}

func TestOverhangAndCaveMouth(t *testing.T) {
	w := flatWorld(square(-2, 5)...)
	// A tunnel that starts in a pit and goes on for 30 blocks
	w.fill(10, 60, 10, 10, 63, 10, 0)
	w.fill(11, 60, 10, 40, 60, 10, 0)
	w.set(12, 59, 10, coal)
	w.set(35, 59, 10, coal)
	w.fill(20, 70, 40, 26, 70, 46, 5) // a roof on nothing
	tl := tileOf(t, w.light(), 0, 0, 0)
	check(t, tl, []want{
		{"floor in the cave mouth", 12, 59, 10, coal, true},
		{"floor beyond the light", 35, 59, 10, 0, false},
		{"roof from below", 23, 70, 43, 5, true},
		{"grass under the roof", 23, 63, 43, 2, true},
	})
}

func TestBorrowedLight(t *testing.T) {
	for _, id := range []uint8{idSlab, idWoodStairs, idCobbStairs, idFarmland} {
		w := flatWorld(square(-2, 5)...)
		w.set(5, 63, 5, id)
		w.set(5, 62, 5, coal)
		// A dark tunnel with a floor of these. Light must not follow it.
		w.fill(20, 60, 20, 20, 63, 20, 0)
		w.fill(20, 40, 20, 20, 59, 20, 0)
		w.fill(21, 40, 20, 50, 40, 20, id)
		w.fill(21, 39, 20, 50, 39, 20, coal)
		tl := tileOf(t, w.light(), 0, 0, 0)
		check(t, tl, []want{
			{"itself", 5, 63, 5, id, true},
			{"block below it", 5, 62, 5, coal, true},
			{"block beside it", 5, 63, 6, 2, true},
			{"first in the row", 21, 40, 20, id, true},
			{"below the first in the row", 21, 39, 20, coal, true},
			{"third in the row", 23, 40, 20, 0, false},
			{"below the third in the row", 23, 39, 20, 0, false},
		})
	}
}

func TestDeepWater(t *testing.T) {
	w := flatWorld(square(-2, 5)...)
	w.fill(10, 20, 10, 20, 63, 20, water)
	w.set(15, 19, 15, coal)
	w.set(9, 30, 15, coal)
	w.set(12, 63, 12, ice) // ice lets it through
	w.set(12, 19, 12, coal)
	w.fill(18, 64, 18, 18, 64, 18, stone) // a post on the water
	w.set(18, 63, 18, stone)
	w.set(18, 19, 18, coal)
	w.fill(40, 20, 40, 44, 30, 44, water) // an underground lake
	w.set(42, 19, 42, coal)
	tl := tileOf(t, w.light(), 0, 0, 0)
	check(t, tl, []want{
		{"deep floor", 15, 19, 15, coal, true},
		{"deep side", 9, 30, 15, coal, true},
		{"water itself", 15, 25, 15, water, true},
		{"floor under ice", 12, 19, 12, coal, true},
		{"floor under a post", 18, 19, 18, 0, false},
		{"floor of an underground lake", 42, 19, 42, 0, false},
		{"underground lake", 42, 25, 42, 0, false},
	})
}

func TestTransparentBlocks(t *testing.T) {
	w := flatWorld(square(-2, 5)...)
	w.set(5, 63, 5, glass)
	w.set(5, 62, 5, coal)
	w.set(10, 63, 10, lava)
	w.set(10, 62, 10, coal)
	w.set(20, 70, 20, leaves, 8+1)
	tl := tileOf(t, w.light(), 0, 0, 0)
	check(t, tl, []want{
		{"under glass", 5, 62, 5, coal, true},
		{"lava", 10, 63, 10, lava, true},
		{"under lava", 10, 62, 10, 0, false},
		{"leaves", 20, 70, 20, leaves, true},
	})
	if got := tl.expand(20, 20)[70]; got.aux != 1|14<<4 {
		t.Errorf("leaves should lose the decay bit and keep their light, got %v", got)
	}
}

func TestMissingChunksAndHeightLimits(t *testing.T) {
	w := flatWorld(pos{0, 0})
	w.set(0, 30, 5, coal)
	w.fill(5, 64, 5, 7, 127, 7, stone)
	w.set(8, 0, 8, coal)
	tl := tileOf(t, w.light(), 0, 0, 0)
	check(t, tl, []want{
		{"face towards a missing chunk", 0, 30, 5, 0, false},
		{"top of the world", 6, 127, 6, stone, true},
		{"below the top of the world", 6, 126, 6, 0, false},
		{"bottom of the world", 8, 0, 8, 0, false},
	})
	if got := tl.expand(20, 5)[0]; got != (cell{0, auxVoid}) {
		t.Errorf("a missing chunk is %v", got)
	}
}

func netherWorld() testWorld {
	w := testWorld{}
	for _, p := range square(-2, 5) {
		w[p] = &chunk{}
		x, z := p.X*16, p.Z*16
		w.fill(x, 0, z, x+15, 126, z+15, netherrack)
		w.fill(x, 0, z, x+15, 0, z+15, bedrock)
		w.fill(x, 127, z, x+15, 127, z+15, bedrock)
	}
	return w
}

func TestNether(t *testing.T) {
	w := netherWorld()
	w.fill(10, 30, 10, 12, 110, 12, 0) // a cavern open at the cut
	w.set(11, 29, 11, glowstone)
	w.fill(13, 30, 11, 50, 30, 11, 0) // a corridor off it
	w.set(15, 29, 11, chest)
	w.set(45, 29, 11, chest)
	w.fill(30, 40, 40, 34, 44, 44, 0) // a closed room
	w.set(32, 40, 42, chest)
	w.set(40, 99, 40, idSlab)
	w.set(40, 98, 40, chest)
	w.set(50, 20, 50, chest)
	// Light stored by mistake must not matter
	for _, c := range w {
		for i := range c.sky {
			c.sky[i] = 0xff
		}
	}
	const cut = 100
	tl := tileOf(t, w, cut, 0, 0)
	check(t, tl, []want{
		{"rock under the cut", 3, 99, 3, netherrack, true},
		{"rock further down", 3, 98, 3, 0, false},
		{"cavern floor", 11, 29, 11, glowstone, true},
		{"corridor near the light", 15, 29, 11, chest, true},
		{"corridor in the dark", 45, 29, 11, 0, false},
		{"closed room", 32, 40, 42, 0, false},
		{"slab at the cut", 40, 99, 40, idSlab, true},
		{"below the slab", 40, 98, 40, chest, true},
		{"buried chest", 50, 20, 50, 0, false},
	})
	for y := cut; y < height; y++ {
		if got := tl.expand(3, 3)[y]; got != (cell{0, 15}) {
			t.Fatalf("y=%d above the cut is %v", y, got)
		}
	}
}

// publicBlocks is the rule written down a second time, cell by cell and as plainly as possible
func publicBlocks(w testWorld, light func(x, y, z int) int) func(x, y, z int) bool {
	exists := func(x, z int) bool { return w[pos{floorDiv(x, 16), floorDiv(z, 16)}] != nil }
	neighbours := func(x, y, z int) [][3]int {
		return [][3]int{{x + 1, y, z}, {x - 1, y, z}, {x, y + 1, z}, {x, y - 1, z}, {x, y, z + 1}, {x, y, z - 1}}
	}
	direct := func(x, y, z int) int {
		if y > 127 {
			return 15
		}
		if y < 0 || !exists(x, z) || opaque[w.get(x, y, z)] {
			return 0
		}
		if l := light(x, y, z); l > 0 {
			return l
		}
		if isWater[w.get(x, y, z)] {
			for up := y + 1; ; up++ {
				if up > 127 {
					return 1
				}
				if opacity[w.get(x, up, z)] == 255 {
					return 0
				}
			}
		}
		return 0
	}
	return func(x, y, z int) bool {
		for _, n := range neighbours(x, y, z) {
			if direct(n[0], n[1], n[2]) > 0 {
				return true
			}
			if n[1] >= 0 && n[1] < 128 && borrowsLight[w.get(n[0], n[1], n[2])] {
				for _, m := range neighbours(n[0], n[1], n[2]) {
					if direct(m[0], m[1], m[2]) > 0 {
						return true
					}
				}
			}
		}
		return false
	}
}

func TestAgainstPlainRule(t *testing.T) {
	rnd := rand.New(rand.NewSource(1))
	ids := []uint8{0, 0, 0, 0, stone, stone, coal, water, water, slab, idWoodStairs, farmland, glass, leaves, ice, lava, torch, chest}
	for _, cut := range []int{0, 60} {
		w := testWorld{}
		for _, p := range square(-1, 4) {
			if p == (pos{2, 2}) || p == (pos{-1, 1}) {
				continue
			}
			w[p] = &chunk{}
			// Blobs, so that there are rooms and lakes and not just noise
			for x := 0; x < 16; x += 2 {
				for z := 0; z < 16; z += 2 {
					for y := 0; y < 70; y += 1 + rnd.Intn(6) {
						bx, bz := p.X*16+x, p.Z*16+z
						w.fill(bx, y, bz, bx+1, min(y+rnd.Intn(6), 127), bz+1, ids[rnd.Intn(len(ids))])
					}
				}
			}
		}
		if cut > 0 {
			for p := range w {
				w.fill(p.X*16, cut, p.Z*16, p.X*16+15, 127, p.Z*16+15, 0)
			}
		}
		w.light()
		public := publicBlocks(w, func(x, y, z int) int {
			c := w[pos{floorDiv(x, 16), floorDiv(z, 16)}]
			i := (x&15)*2048 + (z&15)*128 + y
			return int(c.sky[i/2] >> (4 * (i % 2)) & 15)
		})
		tl := tileOf(t, w, cut, 0, 0)
		sent, hidden := 0, 0
		for x := -1; x <= 64; x++ {
			for z := -1; z <= 64; z++ {
				if w[pos{floorDiv(x, 16), floorDiv(z, 16)}] == nil {
					continue
				}
				for y, got := range tl.expand(x, z) {
					id := w.get(x, y, z)
					if id == 0 {
						if got.id != 0 {
							t.Fatalf("air at %d %d %d became %v", x, y, z, got)
						}
						continue
					}
					if public(x, y, z) {
						sent++
						if got.id != id {
							t.Fatalf("cut %d: block %d at %d %d %d is missing", cut, id, x, y, z)
						}
					} else {
						hidden++
						if !got.hidden() {
							t.Fatalf("cut %d: block %d at %d %d %d leaks as %v", cut, id, x, y, z, got)
						}
					}
				}
			}
		}
		if sent < 1000 || hidden < 1000 {
			t.Errorf("poor test: %d sent, %d hidden", sent, hidden)
		}
	}
}
