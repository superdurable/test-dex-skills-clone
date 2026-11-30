Our photo print shop receives print orders. An order lists between 1 and 200 photos, each with a photo ID, a print size, and a paper type.

- Each photo is rendered by our render service, which takes a few minutes per photo. One render call answers within 5 minutes. Customers expect an order to be ready in about the time of its slowest photo, not the sum of all photos, so all photos of an order are rendered at the same time.
- A render sometimes fails and is tried again, for up to an hour. Trying one photo again must never render the order's other photos again, and one slow or failing photo must not hold up the others.
- An order is ready only when every one of its photos is rendered.
- When an order is ready, produce a packing summary with the number of photos and each photo's render result, and finish the order with it.
- Each photo's render result appears in the packing summary exactly once.
- Shop staff need to read whether an order is still rendering or ready, and its packing summary once it is ready.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
