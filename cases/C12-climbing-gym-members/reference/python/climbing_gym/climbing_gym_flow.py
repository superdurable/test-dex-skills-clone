"""ClimbingGymFlow: one long-lived run per gym holds its member directory and check-in log."""

from __future__ import annotations

from dataclasses import dataclass, field, replace

from dex import Attribute, AttributeMap, Context, Flow, PersistenceSchema, RPCResult, StepList, rpc

# Persisted layout: changing the count or the hash moves members to other partitions.
MEMBER_PARTITION_COUNT = 1000
FNV_OFFSET_BASIS_32 = 2166136261
FNV_PRIME_32 = 16777619

CURRENT_CHECK_IN_CHUNK = "current"
# One chunk is one page of the log.
CHECK_IN_CHUNK_SIZE = 100


@dataclass
class GymMember:
    card_number: str
    full_name: str
    membership_tier: str
    # ISO date, such as "2026-03-14".
    waiver_signed_date: str
    belay_certified: bool


@dataclass
class GymMemberChange:
    """The fields a front desk changes; None keeps the stored value."""

    card_number: str
    full_name: str | None = None
    membership_tier: str | None = None
    waiver_signed_date: str | None = None
    belay_certified: bool | None = None


@dataclass
class MemberPartition:
    members_by_card_number: dict[str, GymMember] = field(default_factory=dict)


@dataclass
class CheckIn:
    sequence: int
    card_number: str
    # Check-in time from the front desk, in epoch milliseconds.
    checked_in_at_millis: int


@dataclass
class CheckInInput:
    card_number: str
    checked_in_at_millis: int


@dataclass
class CheckInChunk:
    check_ins: list[CheckIn] = field(default_factory=list)


@dataclass
class CheckInLogState:
    next_sequence: int
    newest_archived_chunk_token: str = ""


@dataclass
class CheckInPageRequest:
    page_token: str


@dataclass
class CheckInPage:
    page_token: str
    # Newest first.
    check_ins: list[CheckIn]
    # The next older page, or "" at the oldest page.
    older_page_token: str = ""


class ClimbingGymFlow(Flow[None]):
    members_by_card_partition = AttributeMap("members_by_card_partition", MemberPartition)
    check_in_log_state = Attribute("check_in_log_state", CheckInLogState)
    check_in_chunks = AttributeMap("check_in_chunks", CheckInChunk)

    def get_steps(self) -> StepList[None]:
        return StepList.empty()

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            self.members_by_card_partition, self.check_in_log_state, self.check_in_chunks
        )

    @rpc(name="UpsertMember")
    def upsert_member(self, context: Context, input: GymMember) -> RPCResult[GymMember]:
        """Registers a member or replaces the whole record; the caller locks and loads the partition."""
        canonical, partition_name = card_partition(input.card_number)
        member = replace(input, card_number=canonical)
        partition = self.read_member_partition(context, partition_name) or MemberPartition()
        partition.members_by_card_number[canonical] = member
        self.members_by_card_partition.set(context, partition_name, partition)
        return RPCResult(member)

    @rpc(name="UpdateMember")
    def update_member(self, context: Context, input: GymMemberChange) -> RPCResult[GymMember]:
        """Applies only the changed fields; the caller locks and loads the partition."""
        canonical, partition_name = card_partition(input.card_number)
        partition = self.read_member_partition(context, partition_name)
        current = None if partition is None else partition.members_by_card_number.get(canonical)
        if partition is None or current is None:
            raise ValueError(f'member "{canonical}" not found')
        updated = GymMember(
            card_number=canonical,
            full_name=current.full_name if input.full_name is None else input.full_name,
            membership_tier=(
                current.membership_tier if input.membership_tier is None else input.membership_tier
            ),
            waiver_signed_date=(
                current.waiver_signed_date
                if input.waiver_signed_date is None
                else input.waiver_signed_date
            ),
            belay_certified=(
                current.belay_certified if input.belay_certified is None else input.belay_certified
            ),
        )
        partition.members_by_card_number[canonical] = updated
        self.members_by_card_partition.set(context, partition_name, partition)
        return RPCResult(updated)

    @rpc(name="GetMemberByCard")
    def get_member_by_card(self, context: Context, input: str) -> RPCResult[GymMember]:
        """Reads one member; the caller loads only the card's partition."""
        canonical, partition_name = card_partition(input)
        partition = self.read_member_partition(context, partition_name)
        member = None if partition is None else partition.members_by_card_number.get(canonical)
        if member is None:
            raise ValueError(f'member "{canonical}" not found')
        return RPCResult(member)

    @rpc(
        name="RecordCheckIn",
        lock_attributes=(check_in_log_state.lock(), check_in_chunks.lock(CURRENT_CHECK_IN_CHUNK)),
        load_attribute_map_instances=(check_in_chunks.load(CURRENT_CHECK_IN_CHUNK),),
    )
    def record_check_in(self, context: Context, input: CheckInInput) -> RPCResult[CheckIn]:
        """Appends one check-in and archives the current chunk when it is full, in one commit."""
        state = self.check_in_log_state.get(context)
        current_chunk = self.check_in_chunks.get(context, CURRENT_CHECK_IN_CHUNK)
        check_in = CheckIn(
            sequence=state.next_sequence,
            card_number=canonical_card_number(input.card_number),
            checked_in_at_millis=input.checked_in_at_millis,
        )
        if len(current_chunk.check_ins) == CHECK_IN_CHUNK_SIZE:
            archive_token = archived_chunk_token(current_chunk.check_ins[0].sequence)
            self.check_in_chunks.set(context, archive_token, current_chunk)
            state.newest_archived_chunk_token = archive_token
            current_chunk = CheckInChunk([check_in])
        else:
            current_chunk.check_ins.append(check_in)
        state.next_sequence += 1
        self.check_in_chunks.set(context, CURRENT_CHECK_IN_CHUNK, current_chunk)
        self.check_in_log_state.set(context, state)
        return RPCResult(check_in)

    @rpc(name="GetCheckInPage")
    def get_check_in_page(self, context: Context, input: CheckInPageRequest) -> RPCResult[CheckInPage]:
        """Returns one page, newest first; the caller loads only the chunk the token names."""
        page_token = validate_check_in_page_token(input.page_token)
        # An instance that was never written reads as None.
        chunk = self.check_in_chunks.get(context, page_token)
        if chunk is None:
            raise ValueError(f'check-in page "{page_token}" not found')
        page =CheckInPage(page_token, list(reversed(chunk.check_ins)))
        if not chunk.check_ins:
            return RPCResult(page)
        if page_token == CURRENT_CHECK_IN_CHUNK:
            page.older_page_token = self.check_in_log_state.get(context).newest_archived_chunk_token
        else:
            first_sequence = int(page_token)
            if first_sequence > 1:
                page.older_page_token = archived_chunk_token(first_sequence - CHECK_IN_CHUNK_SIZE)
        return RPCResult(page)

    def read_member_partition(self, context: Context, partition_name: str) -> MemberPartition | None:
        """Returns the loaded partition, or None when it was never written."""
        return self.members_by_card_partition.get(context, partition_name)


def card_partition(card_number: str) -> tuple[str, str]:
    """Returns the canonical card number and its partition; the controller and every RPC use it."""
    canonical = canonical_card_number(card_number)
    hash_value = fnv1a_32(canonical.encode("ascii"))
    return canonical, f"partition-{hash_value % MEMBER_PARTITION_COUNT:03d}"


def canonical_card_number(card_number: str) -> str:
    """Removes ASCII whitespace and upper-cases ASCII letters: " abc-12345" -> "ABC-12345"."""
    try:
        encoded = card_number.encode("ascii")
    except UnicodeEncodeError as error:
        raise ValueError("cardNumber must contain only ASCII characters") from error
    canonical = bytearray()
    for value in encoded:
        if value == ord(" ") or ord("\t") <= value <= ord("\r"):
            continue
        if ord("a") <= value <= ord("z"):
            value -= ord("a") - ord("A")
        canonical.append(value)
    if not canonical:
        raise ValueError("cardNumber is required")
    return canonical.decode("ascii")


def fnv1a_32(value: bytes) -> int:
    hash_value = FNV_OFFSET_BASIS_32
    for octet in value:
        hash_value ^= octet
        hash_value = (hash_value * FNV_PRIME_32) & 0xFFFFFFFF
    return hash_value


def validate_check_in_page_token(page_token: str) -> str:
    """An empty token or "current" is the newest page; an archived token is the first sequence."""
    if not page_token or page_token == CURRENT_CHECK_IN_CHUNK:
        return CURRENT_CHECK_IN_CHUNK
    if len(page_token) != 20 or not page_token.isascii() or not page_token.isdigit():
        raise ValueError(f'invalid page token "{page_token}"')
    first_sequence = int(page_token)
    if first_sequence == 0 or (first_sequence - 1) % CHECK_IN_CHUNK_SIZE != 0:
        raise ValueError(f'invalid page token "{page_token}"')
    return page_token


def archived_chunk_token(first_sequence: int) -> str:
    return f"{first_sequence:020d}"
