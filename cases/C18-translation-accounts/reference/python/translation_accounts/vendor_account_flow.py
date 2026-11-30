"""VendorAccountFlow: one long-lived run per vendor account.

A fixed pool of 25 workers takes waiting documents one at a time and runs each as a
TranslateDocumentFlow.
"""

from __future__ import annotations

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    FlowAlreadyStartedError,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    SubFlow,
    SubFlowOptions,
    SubFlowReusePolicy,
    Wait,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from translation_accounts.dex_handles import DexHandles
from translation_accounts.translate_document_flow import TranslateDocumentFlow
from translation_accounts.translation_document import TranslationDocument, VendorAccountLoad

# The vendor allows 25 translations per account at the same time.
TRANSLATION_WORKERS_PER_ACCOUNT = 25
# Each account keeps at most 500 documents waiting.
MAX_WAITING_DOCUMENTS = 500

waiting_documents = Channel("WaitingDocuments", TranslationDocument)
# One notice per worker, so each idle worker can end after the intake closes.
intake_closed_notices = Channel("IntakeClosedNotices", bool)
intake_closed = Attribute("IntakeClosed", bool)
start_document_queued = Attribute("StartDocumentQueued", bool)
translations_in_progress = Attribute("TranslationsInProgress", int)


def read_intake_closed(context: Context) -> bool:
    """A missing value means open: an offer or close may arrive before the first Step."""
    try:
        return intake_closed.get(context)
    except KeyError:
        return False


def read_account_load(context: Context) -> VendorAccountLoad:
    try:
        queued = start_document_queued.get(context)
    except KeyError:
        queued = False
    return VendorAccountLoad(
        waiting_documents=waiting_documents.size(context) + (0 if queued else 1),
        translations_in_progress=(translations_in_progress.get(context) or 0) if queued else 0,
        intake_closed=read_intake_closed(context),
    )


# dex:group group-id:open group-label:"Open intake"
# dex:explanation text:"Queue the document that opened the account and start the 25 translation workers."
class OpenAccountIntake(Step[TranslationDocument]):
    def get_step_options(self) -> StepOptions:
        # Same lock as the offer and close RPCs, so a close that arrived before this Step is kept.
        return StepOptions(execute_lock_attributes=(intake_closed.lock(),))

    def execute(self, context: Context, input: TranslationDocument) -> StepDecision:
        # Convert the reserved slot into the queued document in this commit.
        waiting_documents.publish(context, input)
        start_document_queued.set(context, True)
        try:
            intake_closed.get(context)
        except KeyError:
            intake_closed.set(context, False)
        translations_in_progress.set(context, 0)
        return go_to_many(
            *(StepMovement.of(TakeNextDocument, None) for _ in range(TRANSLATION_WORKERS_PER_ACCOUNT))
        )


# dex:group group-id:translate group-label:"Translate documents"
# dex:explanation text:"Take the oldest waiting document and start its translation, or end once the intake is closed."
class TakeNextDocument(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(intake_closed.lock(), translations_in_progress.lock())
        )

    def wait_for(self, context: Context, input: None) -> Wait:
        # Documents are declared first, so waiting documents are handed back before a worker ends.
        return Wait.any_of(waiting_documents.for_one(), intake_closed_notices.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        documents = waiting_documents.results(context)
        if not documents:
            return graceful_complete()
        if read_intake_closed(context):
            return go_to(ReturnDocumentForResubmission, documents[0])
        translations_in_progress.set(context, (translations_in_progress.get(context) or 0) + 1)
        return go_to(RunTranslation, documents[0])


# dex:group group-id:translate group-label:"Translate documents"
# dex:explanation text:"Run the document's translation job and wait until it ends."
class RunTranslation(Step[TranslationDocument]):
    def __init__(self, translate_document_flow: TranslateDocumentFlow) -> None:
        self.translate_document_flow = translate_document_flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(translations_in_progress.lock(),))

    def wait_for(self, context: Context, input: TranslationDocument) -> Wait:
        # A reopened account run generates the same child Flow IDs as the run before it; restart them
        # so a new document is translated instead of reusing an earlier document's completed result.
        return Wait.until(
            SubFlow.run(
                self.translate_document_flow,
                input,
                SubFlowOptions(reuse_policy=SubFlowReusePolicy.ALWAYS_RESTART),
            )
        )

    def execute(self, context: Context, input: TranslationDocument) -> StepDecision:
        translations_in_progress.set(context, max(0, (translations_in_progress.get(context) or 0) - 1))
        # After a close, TakeNextDocument starts no translation: it hands documents back or ends the worker.
        return go_to(TakeNextDocument, None)


# dex:group group-id:closing group-label:"Close intake"
# dex:explanation text:"Hand a document that was still waiting at the close to a new submission, so it is offered again."
class ReturnDocumentForResubmission(Step[TranslationDocument]):
    def __init__(self, handles: DexHandles) -> None:
        self.handles = handles

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationDocument
    ) -> StepDecision:
        # Stable per account run, so a retried attempt finds the submission it already started.
        resubmission_flow_id = f"{input.submission_number}-returned-{context.run_id}"
        try:
            await self.handles.client().start_flow(
                self.handles.submit_document_flow(), resubmission_flow_id, input
            )
        except FlowAlreadyStartedError:
            pass
        return go_to(TakeNextDocument, None)


class VendorAccountFlow(Flow[TranslationDocument]):
    def __init__(self, handles: DexHandles, translate_document_flow: TranslateDocumentFlow) -> None:
        self.open_account_intake = OpenAccountIntake()
        self.take_next_document = TakeNextDocument()
        self.run_translation = RunTranslation(translate_document_flow)
        self.return_document_for_resubmission = ReturnDocumentForResubmission(handles)

    def get_steps(self) -> StepList[TranslationDocument]:
        return StepList.start_step(self.open_account_intake).other_steps(
            self.take_next_document,
            self.run_translation,
            self.return_document_for_resubmission,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            intake_closed, start_document_queued, translations_in_progress, waiting_documents, intake_closed_notices
        )

    @rpc(lock_attributes=(intake_closed.lock(),))
    def offer_document(self, context: Context, input: TranslationDocument) -> RPCResult[bool]:
        """Queues a document; False when 500 are waiting or the intake is closed, so the caller offers it again later."""
        if read_intake_closed(context):
            return RPCResult(False)
        if read_account_load(context).waiting_documents >= MAX_WAITING_DOCUMENTS:
            return RPCResult(False)
        waiting_documents.publish(context, input)
        return RPCResult(True)

    @rpc(lock_attributes=(intake_closed.lock(),))
    def close_intake(self, context: Context) -> None:
        """Starts no new translation; running ones finish, and then the account run ends."""
        if read_intake_closed(context):
            return
        intake_closed.set(context, True)
        for _ in range(TRANSLATION_WORKERS_PER_ACCOUNT):
            intake_closed_notices.publish(context, True)

    @rpc
    def describe_account_load(self, context: Context) -> RPCResult[VendorAccountLoad]:
        """Reads how many documents wait and how many are being translated."""
        return RPCResult(read_account_load(context))
