package com.hotel.rooms;

import io.superdurable.dex.Flow;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Minimal controller: starts the process, triggers every user action once, and reads the state.
 * The key-card system is a function with a fixed result. Needs a Dex Server (dexcli dev).
 * Usage: RoomApp [dexServerAddress]   (default 127.0.0.1:8801)
 */
public final class RoomApp {
    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : "127.0.0.1:8801";
        String hotel = "HTL" + (System.nanoTime() % 100000);
        String room = "1204";
        RoomFlow flow = new RoomFlow((key, h, r) -> "KEYCARDS-READY");
        try (DexRuntime dex = DexRuntime.start(server,
                java.nio.file.Files.createTempDirectory("rooms-cache").toString(), List.<Flow<?>>of(flow))) {
            RoomController rooms = new RoomController(dex.client(), flow);

            // 1. Manager registers a room; returns before key cards exist.
            RegisterRoomRequest request = new RegisterRoomRequest(
                    hotel, room, "CLEAN_VACANT", "DELUXE", "new carpet", "2026-11-24T08:00:00Z");
            System.out.println("register       : " + rooms.registerRoom(request));
            System.out.println("register again : " + rooms.registerRoom(request) + " (same details)");
            try {
                rooms.registerRoom(new RegisterRoomRequest(hotel, room, "CLEAN_VACANT", "SUITE", null, null));
            } catch (RoomController.RoomConflictException refused) {
                System.out.println("register other : refused: " + refused.getMessage());
            }

            // 2. Front desk screen watches the room.
            AtomicReference<RoomSnapshot> lastSeen = new AtomicReference<>();
            Thread screen = new Thread(() -> {
                long seen = 0;
                while (seen < 5) {
                    Optional<RoomSnapshot> s = rooms.awaitRoomChange(hotel, room, seen, Duration.ofSeconds(20));
                    if (s.isPresent()) {
                        seen = s.get().revision();
                        lastSeen.set(s.get());
                        System.out.println("screen sees    : " + s.get());
                    }
                }
            }, "front-desk-screen");
            screen.start();

            // Wait until key cards are recorded (revision 2), then race two devices on revision 2.
            long base = 1;
            while (rooms.getRoom(hotel, room).map(RoomSnapshot::revision).orElse(0L) < 2) {
                Thread.sleep(100);
            }
            base = 2;
            long expected = base;
            ExecutorService pool = Executors.newFixedThreadPool(2);
            Future<RoomController.ChangeResponse> desk = pool.submit(() -> rooms.changeRoom(hotel, room,
                    new RoomChange(expected, "OCCUPIED", null, null, null)));
            Future<RoomController.ChangeResponse> housekeeper = pool.submit(() -> rooms.changeRoom(hotel, room,
                    new RoomChange(expected, null, null, "minibar restocked", null)));
            System.out.println("front desk     : " + desk.get());
            System.out.println("housekeeper    : " + housekeeper.get());
            pool.shutdown();

            // The loser follows the "try again" instruction with the latest revision.
            RoomSnapshot now = rooms.getRoom(hotel, room).orElseThrow();
            System.out.println("retry          : " + rooms.changeRoom(hotel, room,
                    new RoomChange(now.revision(), "NEEDS_CLEANING", null,
                            now.housekeepingNotes() == null ? "checked out" : now.housekeepingNotes(), null)));
            now = rooms.getRoom(hotel, room).orElseThrow();
            System.out.println("housekeeper    : " + rooms.changeRoom(hotel, room,
                    new RoomChange(now.revision(), "CLEAN_VACANT", null, null, "2026-11-24T14:30:00Z")));

            screen.join(30_000);
            System.out.println("final state    : " + rooms.getRoom(hotel, room).orElseThrow());
            System.out.println("screen last    : " + lastSeen.get());
        }
    }
}
