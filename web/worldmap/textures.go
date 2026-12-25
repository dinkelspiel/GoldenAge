package worldmap

import (
	"archive/zip"
	"io"
	"log"
)

// The files the page may ask for, and where they are in the client jar
var textureFiles = map[string]string{
	"terrain.png": "terrain.png",
	"sun.png":     "terrain/sun.png",
	"clouds.png":  "environment/clouds.png",
	"char.png":    "mob/char.png",
}

// loadTextures reads Mojang's textures out of a beta 1.7.3 client jar. Without one the map uses plain colours.
func loadTextures(jar string) map[string][]byte {
	if jar == "" {
		log.Print("map: MAP_CLIENT_JAR is not set, using plain block colours")
		return nil
	}
	z, err := zip.OpenReader(jar)
	if err != nil {
		log.Printf("map: no textures, using plain block colours: %v", err)
		return nil
	}
	defer z.Close()
	textures := map[string][]byte{}
	for name, path := range textureFiles {
		f, err := z.Open(path)
		if err != nil {
			log.Printf("map: %s is not in the client jar", path)
			continue
		}
		data, err := io.ReadAll(io.LimitReader(f, 4<<20))
		f.Close()
		if err != nil {
			log.Printf("map: reading %s: %v", path, err)
			continue
		}
		textures[name] = data
	}
	if textures["terrain.png"] == nil {
		return nil
	}
	return textures
}
