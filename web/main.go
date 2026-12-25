package main

import (
	"crypto/subtle"
	"database/sql"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	serverdao "github.com/dinkelspiel/goldenage/web/dao/server"
	statisticdao "github.com/dinkelspiel/goldenage/web/dao/statistic"
	"github.com/dinkelspiel/goldenage/web/models"
	"github.com/dinkelspiel/goldenage/web/worldmap"
	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
	_ "github.com/go-sql-driver/mysql"
	_ "github.com/joho/godotenv/autoload"
)

type PostStatisticBody struct {
	ServerId     *int64  `json:"serverId"`
	ServerSecret *string `json:"serverSecret"`

	PlayerCount       int    `json:"playerCount"`
	GameVersion       string `json:"gameVersion"`
	ServerEnvironment string `json:"serverEnvironment"`
	OperatingSystem   string `json:"operatingSystem"`
	Arch              string `json:"arch"`
	JavaVersion       string `json:"javaVersion"`
}

type Config struct {
	DatabaseUrl string
	Port        string
	Map         worldmap.Config
}

func setupRouter(db *sql.DB, worldMap *worldmap.Map) *gin.Engine {
	// Disable Console Color
	// gin.DisableConsoleColor()
	r := gin.New()
	r.Use(gin.LoggerWithConfig(gin.LoggerConfig{
		// One visit to the map asks for hundreds of tiles
		Skip: func(c *gin.Context) bool {
			return strings.Contains(c.Request.URL.Path, "/tiles/") && c.Writer.Status() == http.StatusOK
		},
	}), gin.Recovery())
	r.StaticFile("/", "./static/index.html")

	revalidate := func(c *gin.Context) { c.Header("Cache-Control", "no-cache") }
	r.GET("/map", revalidate, func(c *gin.Context) { c.File("./static/map/index.html") })
	r.Group("/map", revalidate).Static("/assets", "./static/map/assets")
	worldMap.Register(r)

	// Ping test
	r.GET("/ping", func(c *gin.Context) {
		c.String(http.StatusOK, "pong")
	})

	r.POST("/api/statistics", func(c *gin.Context) {
		var body PostStatisticBody
		if err := c.BindJSON(&body); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		createStatistic := models.Statistic{
			ServerId: nil,

			PlayerCount:       body.PlayerCount,
			GameVersion:       body.GameVersion,
			ServerEnvironment: body.ServerEnvironment,
			OperatingSystem:   body.OperatingSystem,
			Arch:              body.Arch,
			JavaVersion:       body.JavaVersion,
		}

		if (body.ServerId != nil) != (body.ServerSecret != nil) {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "serverId or serverSecret was provided but not both. Send none of them for an anonymous statistic",
			})
			return
		}

		if body.ServerId != nil {
			_, err := serverdao.GetServerByIdAndSecret(db, *body.ServerId, *body.ServerSecret)
			if err != nil {
				c.JSON(http.StatusBadRequest, gin.H{
					"error": err.Error(),
				})
				return
			}
			createStatistic.ServerId = body.ServerId
		}
		_, err := statisticdao.CreateStatistic(db, createStatistic)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": err.Error(),
			})
			return
		}

		if body.ServerId == nil {
			c.JSON(http.StatusCreated, gin.H{
				"message": "Created anonymous statistic",
			})
		} else {
			c.JSON(http.StatusCreated, gin.H{
				"message": "Created statistic",
			})
		}
	})

	r.GET("/api/servers/:serverId/statistics/max-player-count", func(c *gin.Context) {
		serverIdString := c.Param("serverId")
		serverId, err := strconv.Atoi(serverIdString)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "serverId must be an int",
			})
			return
		}

		server, err := serverdao.GetServerById(db, int64(serverId))
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": err.Error(),
			})
			return
		}

		playerCount, err := statisticdao.GetMaxPlayerCountForDays(db, *server, 365)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": err.Error(),
			})
			return
		}

		c.JSON(http.StatusOK, gin.H{
			"message": "Success",
			"data":    playerCount,
		})
	})

	r.GET("/api/servers/:serverId/statistics/player-count", func(c *gin.Context) {
		serverIdString := c.Param("serverId")
		serverId, err := strconv.Atoi(serverIdString)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "serverId must be an int",
			})
			return
		}

		server, err := serverdao.GetServerById(db, int64(serverId))
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": err.Error(),
			})
			return
		}

		playerCount, err := statisticdao.GetPlayerCountHistory(db, *server, 48)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": err.Error(),
			})
			return
		}

		c.JSON(http.StatusOK, gin.H{
			"message": "Success",
			"data":    playerCount,
		})
	})

	// Get user value
	// r.GET("/user/:name", func(c *gin.Context) {

	// })

	// Authorized group (uses gin.BasicAuth() middleware)
	// Same than:
	// authorized := r.Group("/")
	// authorized.Use(gin.BasicAuth(gin.Credentials{
	//	  "foo":  "bar",
	//	  "manu": "123",
	//}))
	// authorized := r.Group("/", gin.BasicAuth(gin.Accounts{
	// 	"foo":  "bar", // user:foo password:bar
	// 	"manu": "123", // user:manu password:123
	// }))

	/* example curl for /admin with basicauth header
	   Zm9vOmJhcg== is base64("foo:bar")

		curl -X POST \
	  	http://localhost:8080/admin \
	  	-H 'authorization: Basic Zm9vOmJhcg==' \
	  	-H 'content-type: application/json' \
	  	-d '{"value":"bar"}'
	*/
	// authorized.POST("admin", func(c *gin.Context) {
	// 	user := c.MustGet(gin.AuthUserKey).(string)

	// 	// Parse JSON
	// 	var json struct {
	// 		Value string `json:"value" binding:"required"`
	// 	}

	// 	if c.Bind(&json) == nil {
	// 		db[user] = json.Value
	// 		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	// 	}
	// })

	return r
}

func LoadConfig() (*Config, error) {
	cfg := &Config{
		DatabaseUrl: os.Getenv("DATABASE_URL"),
		Port:        envString("PORT", "8080"),
		Map: worldmap.Config{
			WorldDir:  os.Getenv("MAP_WORLD_DIR"),
			NetherDir: os.Getenv("MAP_NETHER_DIR"),
			CacheDir:  envString("MAP_CACHE_DIR", "./cache/map"),
			ClientJar: os.Getenv("MAP_CLIENT_JAR"),
		},
	}
	var err error
	number := func(name string, fallback, low, high int) int {
		value := os.Getenv(name)
		if value == "" {
			return fallback
		}
		n, e := strconv.Atoi(value)
		if e != nil || n < low || n > high {
			err = fmt.Errorf("%s must be a number from %d to %d", name, low, high)
		}
		return n
	}
	cfg.Map.ServerID = int64(number("MAP_SERVER_ID", 1, 1, math.MaxInt32))
	cfg.Map.NetherCut = number("MAP_NETHER_CUT", 100, 1, 127)
	cfg.Map.Workers = number("MAP_WORKERS", runtime.NumCPU(), 1, 256)
	cfg.Map.Poll = time.Duration(number("MAP_POLL_SECONDS", 30, 1, 3600)) * time.Second
	return cfg, err
}

func envString(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func main() {
	// Load Config
	config, err := LoadConfig()
	if err != nil {
		log.Fatal("Error loading config: ", err)
		return
	}

	// Load Database
	dsn := config.DatabaseUrl
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		log.Fatal("Error opening database: ", err)
		return
	}
	defer db.Close()
	if err = db.Ping(); err != nil {
		log.Fatal("Error pinging database: ", err)
		return
	}

	config.Map.Authorize = func(id int64, secret string) (bool, error) {
		server, err := serverdao.GetServerById(db, id)
		if err != nil {
			return false, err
		}
		// Compared here because MySQL ignores case
		return subtle.ConstantTimeCompare([]byte(server.Secret), []byte(secret)) == 1, nil
	}
	worldMap := worldmap.New(config.Map)
	worldMap.Start()

	r := setupRouter(db, worldMap)
	r.Use(cors.New(cors.Config{
		AllowMethods:     []string{"GET", "POST", "PUT", "PATCH"},
		AllowHeaders:     []string{"Origin", "Content-Type", "Accept"},
		ExposeHeaders:    []string{"Content-Length"},
		AllowCredentials: true,
		AllowOrigins:     []string{"https://packpng.keii.dev/", "https://goldenage.keii.dev/", "https://github.com"},
		MaxAge:           12 * time.Hour,
	}))

	if err := r.Run(":" + config.Port); err != nil {
		log.Fatal("Error starting server: ", err)
	}
}
