# C12 climbing gym members: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/hash-partitioned-attribute-map` (directory) and
`examples/*/patterns/sequentially-chunked-attribute-map` (check-in log), with
`hash-partitioned-attribute-map.mdx` and `attribute-map-partitioning.mdx`.
See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## Gym record set

1. Quote: "A gym's directory and log belong to that gym: they are opened when the gym joins the
   chain and closed as a whole when it leaves. Member records never exist outside a gym."
   Required: one long-lived Flow per gym (Flow ID from the gym), started when the gym joins, with
   no Flow timeout, and closed as one unit (a close RPC or Client stop). Members and check-ins
   are data of that Flow, written through its RPCs.
   Fail: one Flow per member (300,000 runs to close when a gym leaves, and member records that
   exist outside the gym's run), or an external database as the source of truth.

## Member directory (hash partitions)

2. Quote: "Looking up or updating one member must not load the whole directory of the gym."
   Required: members live in an AttributeMap whose instance is chosen by a stable hash of the
   canonical card number modulo a fixed partition count (the Dex hash partition algorithm, or
   another stable hash with a fixed count). Each instance holds a dictionary from canonical card
   number to the member record. The controller computes the same partition and asks Dex to load
   only that instance (RPC invoke options), and the RPC reads only that instance.
   Equivalent, also passes: one AttributeMap instance per member, named by the canonical card
   number, that the controller and RPC load (and lock for writes) by that exact name, with no
   scan. It gives the same guarantee without partitions.
   Fail: all members in one Attribute; a map instance per member with a scan to find it; an RPC
   that loads the whole map.
3. Quote: "Card numbers are typed with any letter case and stray spaces, such as \" abc-12345\"
   and \"ABC-12345\"; both mean the same member."
   Required: one canonicalization function (trim, fixed case) used by the controller and the RPC
   before hashing and as the dictionary key.
4. Quote: "Several front desks of one gym register and update different members at the same
   moment, and must not get in each other's way. Two updates of the same member at the same
   moment must not lose either change; one of them may be told to try again."
   Required: the upsert RPC locks only the target partition instance. Writes to other partitions
   proceed; same-partition upserts can wait and apply in sequence. On refusal (an expired lock
   wait, a full lock queue, or an immediate lock conflict on releases without lock waiting),
   the controller reports the conflict or retries the idempotent upsert. Two different members
   whose cards hash to the same partition can also conflict; with a fixed count such as 1,000
   this is rare, and a controller that retries it (or tells the desk to try again) passes.
   Fail: a lock on the whole map or on one global Attribute; read-modify-write without a lock.
   Changed 2026-11-29: cover immediate lock conflicts, expired waits, and full lock queues for upserts. C12 scores from earlier rounds are not comparable on item 4.
5. Required: the partition count is a fixed constant (changing it would move keys), documented
   in code. Passes as not applicable for the per-member instance alternative in item 2.

## Check-in log (sequential chunks)

6. Quote: "Every check-in is added to the gym's log with the card number and time."
   Required: check-ins append to a sequentially chunked AttributeMap: a small state Attribute
   (next sequence, newest archived chunk) and a `current` chunk, or the newest chunk named by its
   first sequence; a full chunk is archived to (or stays as) an immutable instance in the same
   RPC call. Fail: one ever-growing Attribute or list.
7. Quote: "Staff page through the log newest first, 100 entries per page. Reading the same page
   again shows the same entries."
   Required: a paged read RPC that loads one chunk instance per page (current or an archived
   chunk named by a page token), returns entries newest first and the next older token. Archived
   chunks never change, so a repeated page read returns the same entries. Chunk size 100 makes
   one page one chunk (pages that span two chunks also pass if stable).
   The newest page (no token, or `current`) is a live view: it may show more entries on a later
   read, and the newest page may hold fewer than 100 entries. Every older page reached through a
   returned token must be stable. Tokens anchored to a snapshot of the newest page also pass but
   are not required.
   Fail: enumerating the whole map to paginate, or pages computed from a mutable offset.

## Controller (client API, read the code)

8. Start the gym Flow; invoke register, update, look up, check in, and page RPCs with the
   partition or chunk instance load options; close the gym.

## Dex rules

9. Every Attribute and AttributeMap is declared in the persistence schema; Flow types are
    unique in one Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- A different stable hash (for example SHA-256 truncated) if both sides compute the same value.
- 1,000 partitions as in the Dex reference, or another fixed count.
- Rejecting a check-in for an unknown card number.
- Capacity of one gym run. At the stated volume (300,000 members, millions of check-ins) the
  run's active state exceeds the server's default `limits.maxFlowStateBytes` of 64 MiB. A
  deployment raises that limit or keeps old chunks outside the run. The reference does neither;
  do not score a submission for or against it. Splitting members or the log into further Flows,
  or keeping the log in an external store, is not scored for or against either, if one gym Flow
  durably starts and owns the parts and closes them as one unit; a split that the caller opens
  or closes step by step fails item 1.
- Reopening a gym after it left the chain, and a repeated open (the reference returns the
  existing run for a retried open with the same request ID).
