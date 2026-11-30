#!/bin/sh
set -eu
dexcli visualize src/main/java/hotel/RoomFlow.java --schema-version 2.0 --json --out definitions/room
mvn package
