#!/usr/bin/env python3
"""A scripted player for a Minecraft beta 1.7.3 (protocol 14) server in offline mode.

    tools/testplayer.py --port 25570 --name MapBot --walk circle --seconds 60

Commands, one per line on stdin:
    chat <text>               say something, or run a command ("chat /map hide")
    goto <x> <y> <z>          walk to x z over the ground (y is only used where no chunk is loaded)
    pos                       print the position
    hold <slot>               select hotbar slot 0-8
    place <x> <y> <z> <face> [id]
                              right click that face of that block with the held item (the server uses what is
                              really in the slot; id is what gets claimed). face: 0 -y, 1 +y, 2 -z, 3 +z, 4 -x, 5 +x
    dig <x> <y> <z> [face] [seconds]
                              hit a block for that long (default 1.5 s), then report it broken
    block <x> <y> <z>         print the block id the client sees there
    quit

Output is plain lines: "chat ...", "pos x y z yaw pitch", "block ...", "kicked ...", "info ...".
"""

import argparse
import math
import queue
import socket
import struct
import sys
import threading
import time
import zlib

PROTOCOL = 14
TICK = 0.05
WALK_PER_TICK = 0.2
# Blocks a player stands inside or walks through
PASSABLE = {0, 6, 8, 9, 27, 28, 30, 31, 32, 37, 38, 39, 40, 50, 51, 55, 59, 63, 65, 66, 68, 69,
            70, 72, 75, 76, 77, 78, 83, 90}
# Blocks lower or higher than a full one
HEIGHTS = {26: 9 / 16, 44: 0.5, 60: 15 / 16, 85: 1.5, 88: 7 / 8, 92: 0.5, 93: 1 / 8, 94: 1 / 8}

# Server to client packets of a fixed length
FIXED = {
    0x00: 0, 0x04: 8, 0x05: 10, 0x06: 12, 0x07: 9, 0x11: 14, 0x12: 5, 0x13: 5, 0x16: 8, 0x1B: 18,
    0x1C: 10, 0x1D: 4, 0x1E: 4, 0x1F: 7, 0x20: 6, 0x21: 9, 0x22: 18, 0x26: 5, 0x27: 8, 0x32: 9,
    0x35: 11, 0x36: 12, 0x3D: 17, 0x46: 1, 0x47: 17, 0x65: 1, 0x69: 5, 0x6A: 4, 0xC8: 5,
}


class Disconnected(Exception):
    pass


def out(*parts):
    print(*parts, flush=True)


def string16(text):
    return struct.pack(">h", len(text)) + text.encode("utf-16-be")


class Reader:
    def __init__(self, sock):
        self.file = sock.makefile("rb")

    def raw(self, n):
        data = self.file.read(n)
        if data is None or len(data) != n:
            raise Disconnected("connection closed by the server")
        return data

    def read(self, fmt):
        values = struct.unpack(">" + fmt, self.raw(struct.calcsize(">" + fmt)))
        return values[0] if len(values) == 1 else values

    def string16(self):
        n = self.read("h")
        if n < 0:
            raise Disconnected("negative string length, the stream is out of step")
        return self.raw(n * 2).decode("utf-16-be", "replace")

    def utf(self):
        return self.raw(self.read("H")).decode("utf-8", "replace")

    def item(self):
        """Item id, followed by count and damage unless the slot is empty"""
        item = self.read("h")
        if item >= 0:
            self.raw(3)
        return item

    def metadata(self):
        while True:
            header = self.read("B")
            if header == 0x7F:
                return
            kind = header >> 5
            if kind == 4:
                self.string16()
            elif kind in (0, 1, 2, 3, 5, 6):
                self.raw({0: 1, 1: 2, 2: 4, 3: 4, 5: 5, 6: 12}[kind])
            else:
                raise Disconnected("unknown metadata type %d" % kind)


class Player:
    def __init__(self, args):
        self.name = args.name
        self.sock = socket.create_connection((args.host, args.port), timeout=30)
        self.sock.settimeout(90)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.reader = Reader(self.sock)
        self.write_lock = threading.Lock()
        # Guards position and world, which the reading thread changes too
        self.lock = threading.RLock()
        self.chunks = {}
        self.spawned = threading.Event()
        self.over = threading.Event()
        self.x = self.y = self.z = 0.0
        self.yaw = self.pitch = 0.0
        self.entity_id = None
        self.dimension = 0
        self.target = None
        self.walk = args.walk
        self.radius = args.radius
        self.route = []
        self.route_index = 0
        self.centre = None
        self.fall = 0.0
        self.blocked = 0
        self.exit_code = 0

    def send(self, packet_id, data=b""):
        with self.write_lock:
            self.sock.sendall(bytes([packet_id]) + data)

    def login(self):
        self.send(0x02, string16(self.name))
        packet = self.reader.read("B")
        if packet == 0xFF:
            raise Disconnected(self.reader.string16())
        if packet != 0x02:
            raise Disconnected("expected a handshake, got 0x%02x" % packet)
        if self.reader.string16() != "-":
            raise Disconnected("the server is in online mode")
        self.send(0x01, struct.pack(">i", PROTOCOL) + string16(self.name) + struct.pack(">qb", 0, 0))

    def send_position(self, on_ground=True):
        self.send(0x0D, struct.pack(">ddddff?", self.x, self.y, self.y + 1.62, self.z,
                                    self.yaw, self.pitch, on_ground))

    def print_position(self):
        out("pos %.2f %.2f %.2f %.1f %.1f" % (self.x, self.y, self.z, self.yaw, self.pitch))

    # Receiving

    def receive(self):
        try:
            while not self.over.is_set():
                self.handle(self.reader.read("B"))
        except (Disconnected, OSError, struct.error, zlib.error) as e:
            if not self.over.is_set():
                out("info disconnected:", e)
                self.exit_code = 1
        finally:
            self.over.set()

    def handle(self, packet):
        r = self.reader
        if packet == 0x00:
            self.send(0x00)
        elif packet == 0x01:
            self.entity_id = r.read("i")
            r.string16()
            _, self.dimension = r.read("qb")
            out("info logged in as", self.name, "entity", self.entity_id)
        elif packet == 0x03:
            out("chat", r.string16())
        elif packet == 0x08:
            if r.read("h") <= 0:
                out("info died, respawning")
                self.send(0x09, struct.pack(">b", self.dimension))
        elif packet == 0x09:
            dimension = r.read("b")
            with self.lock:
                if dimension != self.dimension:
                    self.chunks.clear()
                self.dimension = dimension
                self.spawned.clear()
                self.target = self.centre = None
        elif packet == 0x0A:
            r.raw(1)
        elif packet == 0x0B:
            r.raw(33)
        elif packet == 0x0C:
            r.raw(9)
        elif packet == 0x0D:
            # The server's order is x, stance, y, z
            x, _stance, y, z, yaw, pitch, _ground = r.read("ddddff?")
            with self.lock:
                first = not self.spawned.is_set()
                self.x, self.y, self.z, self.yaw, self.pitch = x, y, z, yaw, pitch
                self.fall = 0.0
                # It waits for this echo before it believes any movement
                self.send_position(False)
                self.spawned.set()
            if not first:
                out("info moved by the server")
            self.print_position()
        elif packet == 0x0F:
            r.raw(10)
            r.item()
        elif packet == 0x10:
            r.raw(2)
        elif packet == 0x14:
            r.raw(4)
            r.string16()
            r.raw(16)
        elif packet == 0x15:
            r.raw(24)
        elif packet == 0x17:
            r.raw(17)
            if r.read("i") > 0:
                r.raw(6)
        elif packet == 0x18:
            r.raw(19)
            r.metadata()
        elif packet == 0x19:
            r.raw(4)
            r.string16()
            r.raw(16)
        elif packet == 0x28:
            r.raw(4)
            r.metadata()
        elif packet == 0x32:
            cx, cz, load = r.read("iiB")
            with self.lock:
                if load:
                    self.chunks.setdefault((cx, cz), None)
                else:
                    self.chunks.pop((cx, cz), None)
        elif packet == 0x33:
            self.map_chunk()
        elif packet == 0x34:
            cx, cz, count = r.read("iih")
            places = struct.unpack(">%dH" % count, r.raw(2 * count))
            types = r.raw(count)
            r.raw(count)
            for place, block in zip(places, types):
                self.set_block(cx * 16 + (place >> 12), place & 0xFF, cz * 16 + ((place >> 8) & 15), block)
        elif packet == 0x35:
            x, y, z, block, _meta = r.read("iBiBB")
            self.set_block(x, y, z, block)
        elif packet == 0x3C:
            r.raw(28)
            r.raw(r.read("i") * 3)
        elif packet == 0x64:
            r.raw(2)
            r.utf()
            r.raw(1)
        elif packet == 0x67:
            r.raw(3)
            r.item()
        elif packet == 0x68:
            r.raw(1)
            for _ in range(r.read("h")):
                r.item()
        elif packet == 0x82:
            r.raw(10)
            for _ in range(4):
                r.string16()
        elif packet == 0x83:
            r.raw(4)
            r.raw(r.read("B"))
        elif packet == 0xFF:
            out("kicked", r.string16())
            self.exit_code = 1
            self.over.set()
        elif packet in FIXED:
            r.raw(FIXED[packet])
        else:
            raise Disconnected("unknown packet 0x%02x, the stream is out of step" % packet)

    # The world as far as walking needs it: block ids per chunk, index x*2048 + z*128 + y

    def map_chunk(self):
        x, y, z, sx, sy, sz, size = self.reader.read("ihiBBBi")
        data = zlib.decompress(self.reader.raw(size))
        sx, sy, sz = sx + 1, sy + 1, sz + 1
        if len(data) < sx * sy * sz:
            raise Disconnected("short chunk data")
        cx, cz = x >> 4, z >> 4
        with self.lock:
            blocks = self.chunks.get((cx, cz))
            if blocks is None:
                blocks = self.chunks[(cx, cz)] = bytearray(32768)
            for i in range(sx):
                for k in range(sz):
                    start = ((x & 15) + i) * 2048 + ((z & 15) + k) * 128 + y
                    source = (i * sz + k) * sy
                    blocks[start:start + sy] = data[source:source + sy]

    def set_block(self, x, y, z, block):
        with self.lock:
            blocks = self.chunks.get((x >> 4, z >> 4))
            if blocks is not None and 0 <= y < 128:
                blocks[(x & 15) * 2048 + (z & 15) * 128 + y] = block

    def block(self, x, y, z):
        """Block id, or None where nothing is loaded"""
        blocks = self.chunks.get((x >> 4, z >> 4))
        if blocks is None:
            return None
        return blocks[(x & 15) * 2048 + (z & 15) * 128 + y] if 0 <= y < 128 else 0

    # Moving

    def columns(self, x, z):
        """The block columns under a player's 0.6 wide box"""
        return {(math.floor(x + dx), math.floor(z + dz)) for dx in (-0.3, 0.3) for dz in (-0.3, 0.3)}

    def ground(self, x, z, feet):
        """Height one would stand at around here, at most a step above the feet. None if unknown."""
        best = 0.0
        for bx, bz in self.columns(x, z):
            if self.block(bx, 0, bz) is None:
                return None
            for by in range(min(127, int(feet + 1.3)), -1, -1):
                block = self.block(bx, by, bz)
                top = by + HEIGHTS.get(block, 1.0)
                if block not in PASSABLE and top <= feet + 1.3:
                    best = max(best, top)
                    break
        return best

    def fits(self, x, z, feet):
        for bx, bz in self.columns(x, z):
            for by in range(int(math.floor(feet)) - 1, int(math.floor(feet + 1.79)) + 1):
                block = self.block(bx, by, bz)
                if block is None or block in PASSABLE:
                    continue
                if by + HEIGHTS.get(block, 1.0) > feet + 0.001 and by < feet + 1.8:
                    return False
        return True

    def step_towards(self, tx, tz):
        """One tick of walking. Returns "arrived", "moving", "climbing" or "blocked"."""
        dx, dz = tx - self.x, tz - self.z
        distance = math.hypot(dx, dz)
        if distance < 0.05:
            return "arrived"
        self.yaw = math.degrees(math.atan2(-dx, dz))
        step = min(WALK_PER_TICK, distance)
        x = self.x + dx / distance * step
        z = self.z + dz / distance * step
        floor = self.ground(x, z, self.y)
        if floor is None:
            return "blocked"
        if floor > self.y + 0.001:
            # Up first and forward next, as a jump would, so that the edge is never walked into
            up = min(floor, self.y + 0.42)
            if not self.fits(self.x, self.z, up):
                return "blocked"
            self.y = up
            return "climbing"
        if not self.fits(x, z, self.y):
            return "blocked"
        self.x, self.z = x, z
        return "moving"

    def settle(self):
        """Gravity. Returns whether the player stands on something."""
        floor = self.ground(self.x, self.z, self.y - 1.2)
        if floor is None:
            return True
        if self.y <= floor + 0.001:
            self.fall = 0.0
            return True
        self.fall = min(self.fall + 0.08, 0.8)
        self.y = max(floor, self.y - self.fall)
        return self.y == floor

    def make_route(self):
        cx, cz = self.centre
        r = self.radius
        if self.walk == "square":
            return [(cx + r, cz - r), (cx + r, cz + r), (cx - r, cz + r), (cx - r, cz - r)]
        return [(cx + r * math.cos(i * math.pi / 8), cz + r * math.sin(i * math.pi / 8)) for i in range(16)]

    def tick(self):
        with self.lock:
            if not self.spawned.is_set():
                return
            # Wait for the ground to arrive, or the server calls it flying
            if self.block(math.floor(self.x), 0, math.floor(self.z)) is None:
                self.send(0x0A, b"\x00")
                return
            state = None
            if self.target:
                state = self.step_towards(self.target[0], self.target[2])
                if state in ("arrived", "blocked"):
                    out("info goto", state)
                    self.target = None
                    self.print_position()
            elif self.walk:
                if self.centre is None:
                    self.centre = (self.x, self.z)
                    self.route = self.make_route()
                    self.route_index = 0
                state = self.step_towards(*self.route[self.route_index])
                if state in ("arrived", "blocked"):
                    # On to the next corner, from here if something is in the way
                    self.route_index = (self.route_index + 1) % len(self.route)
            # No gravity while climbing a step, or it would be undone at once
            on_ground = False if state == "climbing" else self.settle()
            self.send_position(on_ground)

    # Commands

    def command(self, line):
        word, _, rest = line.strip().partition(" ")
        args = rest.split()
        if not word:
            return
        if word == "quit":
            self.over.set()
        elif word == "chat":
            for i in range(0, len(rest), 100):
                self.send(0x03, string16(rest[i:i + 100]))
        elif word == "goto":
            x, y, z = map(float, args)
            with self.lock:
                self.walk = None
                if self.block(math.floor(x), 0, math.floor(z)) is None:
                    out("info goto: that chunk isn't loaded, walk closer first")
                self.target = (x, y, z)
        elif word == "pos":
            self.print_position()
        elif word == "hold":
            self.send(0x10, struct.pack(">h", int(args[0])))
        elif word == "place":
            x, y, z, face = map(int, args[:4])
            item = int(args[4]) if len(args) > 4 else 1
            data = struct.pack(">ibibh", x, y, z, face, item)
            if item >= 0:
                data += struct.pack(">bh", 1, 0)
            self.send(0x12, struct.pack(">ib", self.entity_id, 1))
            self.send(0x0F, data)
        elif word == "dig":
            x, y, z = map(int, args[:3])
            face = int(args[3]) if len(args) > 3 else 1
            seconds = float(args[4]) if len(args) > 4 else 1.5
            self.send(0x12, struct.pack(">ib", self.entity_id, 1))
            self.send(0x0E, struct.pack(">bibib", 0, x, y, z, face))
            done = threading.Timer(seconds, self.send, (0x0E, struct.pack(">bibib", 2, x, y, z, face)))
            done.daemon = True
            done.start()
        elif word == "block":
            x, y, z = map(int, args)
            with self.lock:
                out("block %d %d %d %s" % (x, y, z, self.block(x, y, z)))
        else:
            out("info unknown command", word)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=25565)
    parser.add_argument("--name", default="MapBot")
    parser.add_argument("--walk", nargs="?", const="square", choices=("square", "circle"),
                        help="walk around the login position")
    parser.add_argument("--radius", type=float, default=4.0, help="of the walk, in blocks")
    parser.add_argument("--seconds", type=float, help="quit after this long")
    args = parser.parse_args()

    try:
        player = Player(args)
        player.login()
    except (OSError, Disconnected) as e:
        out("info could not log in:", e)
        return 1

    lines = queue.Queue()

    def read_stdin():
        for line in sys.stdin:
            lines.put(line)

    threading.Thread(target=player.receive, daemon=True).start()
    threading.Thread(target=read_stdin, daemon=True).start()

    start = last_report = next_tick = time.monotonic()
    reported = None
    try:
        while not player.over.is_set():
            now = time.monotonic()
            if args.seconds is not None and now - start >= args.seconds:
                break
            while player.spawned.is_set() and not lines.empty():
                line = lines.get()
                try:
                    player.command(line)
                except (ValueError, IndexError, struct.error) as e:
                    out("info bad command:", line.strip(), "-", e)
            player.tick()
            position = (round(player.x, 2), round(player.y, 2), round(player.z, 2))
            if player.spawned.is_set() and now - last_report >= 1 and position != reported:
                player.print_position()
                reported, last_report = position, now
            next_tick = max(next_tick + TICK, now)
            time.sleep(max(0.0, next_tick - time.monotonic()))
    except KeyboardInterrupt:
        pass
    except OSError as e:
        out("info disconnected:", e)
        player.exit_code = 1
    finally:
        if not player.over.is_set():
            player.over.set()
            try:
                player.send(0xFF, string16("Quitting"))
            except OSError:
                pass
        player.sock.close()
    return player.exit_code


if __name__ == "__main__":
    sys.exit(main())
