package worldmap

const (
	idAir        = 0
	idLeaves     = 18
	idSlab       = 44
	idWoodStairs = 53
	idFarmland   = 60
	idCobbStairs = 67
)

// opacity is how much sky light a block takes. It was dumped from the beta 1.7.3 server. Everything that isn't listed is an
// opaque cube with opacity 255.
var opacity = [256]uint8{}

// opaque marks the full cubes. Lava, slabs, stairs and farmland stop light too, but can be seen past.
var opaque = [256]bool{}

// borrowsLight marks the blocks that always store sky light 0 although light reaches them
var borrowsLight = [256]bool{idSlab: true, idWoodStairs: true, idFarmland: true, idCobbStairs: true}

var isWater = [256]bool{8: true, 9: true}

// metaMask keeps the metadata bits that change how a block looks. The rest (growth timers, decay checks) would only
// make tiles change for nothing.
var metaMask = [256]uint8{}

func init() {
	for i := range opaque {
		opaque[i] = true
		opacity[i] = 255
		metaMask[i] = 15
	}
	seeThrough := map[uint8][]int{
		0: {idAir, 6, 20, 26, 27, 28, 29, 31, 32, 33, 34, 36, 37, 38, 39, 40, 50, 51, 52, 55, 59, 63, 64, 65, 66, 68,
			69, 70, 71, 72, 75, 76, 77, 78, 81, 83, 85, 90, 92, 93, 94, 96},
		1:   {idLeaves, 30},
		3:   {8, 9, 79},
		255: {10, 11, idSlab, idWoodStairs, idFarmland, idCobbStairs},
	}
	for o, ids := range seeThrough {
		for _, id := range ids {
			opaque[id] = false
			opacity[id] = o
		}
	}
	metaMask[6] = 3
	metaMask[idLeaves] = 3
	for _, id := range []int{1, 2, 3, 4, 5, 7, 12, 13, 51, 79, 81, 82, 83, 87, 88} {
		metaMask[id] = 0
	}
}
