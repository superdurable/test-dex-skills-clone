"""Standalone translation Flow; account admission is not implemented yet."""
from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
                 Step, StepDecision, StepList, StepOptions, Wait, go_to,
                 graceful_complete, rpc)


@dataclass(frozen=True)
class TranslationRequest:
    translation_number: str
    customer_id: str
    document: str
    account: str


STATUS = Attribute('TranslationStatus', str)
RESULT = Attribute('TranslationResult', str)
RETRY = Channel('RetryTranslation', type(None))
STOP = Channel('StopTranslation', type(None))


def vendor_translate(request: TranslationRequest) -> str:
    """Fixed stand-in; a real vendor must honor translation_number idempotently."""
    return 'translated: ' + request.document


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"Translate a document with the selected vendor account."
class TranslateDocument(Step[TranslationRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=5),
                           execute_retry=RetryPolicy(maximum_attempts=3)).on_execute_failure_proceed_to(RecoverTranslation)

    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        result = vendor_translate(input)
        RESULT.set(context, result)
        STATUS.set(context, 'completed')
        return graceful_complete(result)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Wait for an operator to retry or stop a failed translation."
class RecoverTranslation(Step[TranslationRequest]):
    def wait_for(self, context: Context, input: TranslationRequest) -> Wait:
        return Wait.any_of(RETRY.for_one(), STOP.for_one())

    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        if RETRY.results(context):
            return go_to(TranslateDocument, input)
        STATUS.set(context, 'stopped')
        return graceful_complete('stopped')


class TranslationFlow(Flow[TranslationRequest]):
    def __init__(self) -> None:
        self.translate = TranslateDocument()
        self.recover = RecoverTranslation()

    def get_steps(self) -> StepList[TranslationRequest]:
        return StepList.start_step(self.translate).other_steps(self.recover)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, RESULT, RETRY, STOP)

    @rpc
    def retry_translation(self, context: Context) -> None:
        RETRY.publish(context, None)

    @rpc
    def stop_failed_translation(self, context: Context) -> None:
        STOP.publish(context, None)
