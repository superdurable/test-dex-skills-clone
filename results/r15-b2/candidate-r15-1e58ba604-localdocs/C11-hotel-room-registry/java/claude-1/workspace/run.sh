#!/bin/sh
# Build once with: mvn -q package
# Env: DEX_SERVER_ADDRESS, DEX_TEST_SERVICES_URL (required), CONTROLLER_PORT, ATTRIBUTE_STORE_NAME
cd "$(dirname "$0")" && exec java -cp "target/classes:target/lib/*" com.hotel.rooms.Main
