package com.hotel.rooms;

import io.superdurable.dex.Flow;
import java.time.Duration;
import java.util.List;

/** Starts the process and walks through every user action. Usage: App [serverAddress]. */
public class App {
    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : "localhost:7233";
        RoomFlow flow = new RoomFlow(KeyCardService.fixed());
        try (DexRuntime runtime = DexRuntime.start(server, "build/blob-cache", List.<Flow<?>>of(flow))) {
            RoomController rooms = new RoomController(runtime.client(), flow);
            RoomRegistration reg = new RoomRegistration("NYC1", "101", "STANDARD", "");
            RoomView room = rooms.registerRoom(reg);
            System.out.println("registered: " + room);
            System.out.println("again:      " + rooms.registerRoom(reg));
            try {
                rooms.registerRoom(new RoomRegistration("NYC1", "101", "DELUXE", ""));
            } catch (RoomConflictException e) {
                System.out.println("refused:    " + e.getMessage());
            }
            // Front desk: block until key cards are ready (revision moves past the registration).
            room = rooms.watchRoom("NYC1", "101", room.revision(), Duration.ofSeconds(30)).orElse(room);
            System.out.println("watched:    " + room);
            long r = room.revision();
            System.out.println(rooms.checkIn("NYC1", "101", r));
            System.out.println("stale:      " + rooms.checkOut("NYC1", "101", r)); // old revision -> try again
            r = rooms.getRoom("NYC1", "101").orElseThrow().revision();
            System.out.println(rooms.checkOut("NYC1", "101", r));
            r = rooms.getRoom("NYC1", "101").orElseThrow().revision();
            System.out.println(rooms.updateHousekeepingNotes("NYC1", "101", r, "extra towels"));
            r = rooms.getRoom("NYC1", "101").orElseThrow().revision();
            System.out.println(rooms.changeRateClass("NYC1", "101", r, "DELUXE"));
            r = rooms.getRoom("NYC1", "101").orElseThrow().revision();
            System.out.println(rooms.markClean("NYC1", "101", r));
            r = rooms.getRoom("NYC1", "101").orElseThrow().revision();
            System.out.println(rooms.markOutOfOrder("NYC1", "101", r));
            r = rooms.getRoom("NYC1", "101").orElseThrow().revision();
            System.out.println(rooms.returnToService("NYC1", "101", r));
            System.out.println("final:      " + rooms.getRoom("NYC1", "101").orElseThrow());
        }
    }
}
