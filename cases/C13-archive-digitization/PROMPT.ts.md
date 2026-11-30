Our city archive digitizes collections of scanned pages. A collection has up to 2,000 boxes, and a box holds a few hundred pages.

- Two kinds of work cover every collection, each going from the first box to the last: text recognition through an OCR service, and image clean-up through a color correction service. Both start when the digitization starts, and neither kind may wait for the other. A box takes 5 to 20 minutes for either kind.
- Each service requires a 1-minute pause between two boxes from the same customer. Each service accepts a reference chosen by the caller and ignores a repeated request with the same reference.
- An archivist can stop a digitization at any time, for example when a service's monthly quota runs out. Each kind then finishes the box it is working on, because a half-processed box is unusable, and does not start another one.
- The digitization ends when both kinds have finished all boxes or stopped. A restart of our servers must never process a finished box again.
- Archivists need to see, for each kind, how many boxes are done and whether it stopped early.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
