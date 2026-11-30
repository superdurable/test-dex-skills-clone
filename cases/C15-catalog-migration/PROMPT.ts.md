Our public library is moving its catalog from the old catalog system to a new one. A migration has a migration number and covers one library branch, up to 2 million records.

- The old system's export returns records in pages of 500, and fetching a page can take up to a minute. The old system is switched off on a fixed date, so reading must finish as early as possible: reading goes on while earlier records are still being written to the new catalog.
- The new catalog takes one record per call and must receive the records in exactly the order the export returned them, because later records refer to earlier ones. It accepts the record number as a reference and ignores a repeated write of the same record.
- The migration is finished only after every record that was read has been written to the new catalog. It then reports how many records were read and how many were written.
- Librarians need to see, during the migration, how many records have been read and how many written.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
