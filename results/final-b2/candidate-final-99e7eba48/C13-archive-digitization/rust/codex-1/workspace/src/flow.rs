use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc, RpcList, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Collection {
    pub customer: String,
    pub boxes: u32,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Progress {
    pub done: u32,
    pub stopped_early: bool,
    pub finished: bool,
}

pub static STOP: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("stop-requested"));
pub static OCR: LazyLock<Attribute<Progress>> = LazyLock::new(|| Attribute::new("ocr-progress"));
pub static COLOR: LazyLock<Attribute<Progress>> =
    LazyLock::new(|| Attribute::new("color-progress"));
static OCR_STOP: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("ocr-stop"));
static COLOR_STOP: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("color-stop"));
pub const STOP_DIGITIZATION: Rpc<(), ()> = Rpc::new("StopDigitization");

#[derive(Default)]
pub struct DigitizationFlow {
    begin: OpenCollection,
    ocr_admit: AdmitOcr,
    ocr: RecognizeBox,
    ocr_pause: PauseOcr,
    color_admit: AdmitColor,
    color: CorrectBox,
    color_pause: PauseColor,
}
impl Flow for DigitizationFlow {
    type StartInput = Collection;
    fn steps(&self) -> StepList<'_, Collection> {
        StepList::start(&self.begin)
            .and(&self.ocr_admit)
            .and(&self.ocr)
            .and(&self.ocr_pause)
            .and(&self.color_admit)
            .and(&self.color)
            .and(&self.color_pause)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STOP)
            .attribute(&OCR)
            .attribute(&COLOR)
            .channel(&OCR_STOP)
            .channel(&COLOR_STOP)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure_without_input(STOP_DIGITIZATION.lock(STOP.lock()), Self::stop)
    }
}
impl DigitizationFlow {
    fn stop(&self, ctx: &mut Context) -> HandlerResult<()> {
        if !STOP.get(ctx)?.unwrap_or(false) {
            STOP.set(ctx, true)?;
            OCR_STOP.publish(ctx, ())?;
            COLOR_STOP.publish(ctx, ())?;
        }
        Ok(())
    }
}
// dex:group group-id:opening group-label:"Open collection"
// dex:explanation text:"Start the independent OCR and color correction lanes."
#[derive(Default)]
struct OpenCollection;
impl Step for OpenCollection {
    type Input = Collection;
    fn execute(&self, ctx: &mut Context, c: Collection) -> HandlerResult<StepDecision> {
        OCR.set(ctx, Progress::default())?;
        COLOR.set(ctx, Progress::default())?;
        Ok(StepDecision::go_to_many([
            StepMovement::to(&AdmitOcr, c.clone()),
            StepMovement::to(&AdmitColor, c),
        ]))
    }
}
// dex:group group-id:ocr group-label:"OCR"
// dex:explanation text:"Admit the next OCR box or finish the OCR lane."
#[derive(Default)]
struct AdmitOcr;
impl Step for AdmitOcr {
    type Input = Collection;
    fn options(&self) -> StepOptions<Collection> {
        StepOptions::new().execute_lock(STOP.lock())
    }
    fn execute(&self, ctx: &mut Context, c: Collection) -> HandlerResult<StepDecision> {
        let mut p = OCR.get_required(ctx)?;
        if p.done == c.boxes || STOP.get(ctx)?.unwrap_or(false) {
            p.finished = true;
            p.stopped_early = p.done < c.boxes;
            OCR.set(ctx, p)?;
            return Ok(StepDecision::graceful_complete("ocr finished".to_string()));
        }
        Ok(StepDecision::go_to(&RecognizeBox, c))
    }
}
// dex:group group-id:ocr group-label:"OCR"
// dex:explanation text:"Recognize one complete box and record its progress."
#[derive(Default)]
struct RecognizeBox;
impl Step for RecognizeBox {
    type Input = Collection;
    fn execute(&self, ctx: &mut Context, c: Collection) -> HandlerResult<StepDecision> {
        let mut p = OCR.get_required(ctx)?;
        recognize(
            &c.customer,
            p.done + 1,
            &format!("{}:ocr:{}", ctx.flow_id(), p.done + 1),
        );
        p.done += 1;
        OCR.set(ctx, p.clone())?;
        if p.done == c.boxes {
            return Ok(StepDecision::go_to(&AdmitOcr, c));
        }
        Ok(StepDecision::go_to(&PauseOcr, c))
    }
}
// dex:group group-id:ocr group-label:"OCR"
// dex:explanation text:"Wait one minute or react to a stop request."
#[derive(Default)]
struct PauseOcr;
impl Step for PauseOcr {
    type Input = Collection;
    fn wait_for(&self, _: &mut Context, _: Collection) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            OCR_STOP.for_one(),
            Timer::by_duration(Duration::from_secs(60)),
        ]))
    }
    fn execute(&self, _: &mut Context, c: Collection) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(&AdmitOcr, c))
    }
}
// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Admit the next color correction box or finish the lane."
#[derive(Default)]
struct AdmitColor;
impl Step for AdmitColor {
    type Input = Collection;
    fn options(&self) -> StepOptions<Collection> {
        StepOptions::new().execute_lock(STOP.lock())
    }
    fn execute(&self, ctx: &mut Context, c: Collection) -> HandlerResult<StepDecision> {
        let mut p = COLOR.get_required(ctx)?;
        if p.done == c.boxes || STOP.get(ctx)?.unwrap_or(false) {
            p.finished = true;
            p.stopped_early = p.done < c.boxes;
            COLOR.set(ctx, p)?;
            return Ok(StepDecision::graceful_complete(
                "color finished".to_string(),
            ));
        }
        Ok(StepDecision::go_to(&CorrectBox, c))
    }
}
// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Correct one complete box and record its progress."
#[derive(Default)]
struct CorrectBox;
impl Step for CorrectBox {
    type Input = Collection;
    fn execute(&self, ctx: &mut Context, c: Collection) -> HandlerResult<StepDecision> {
        let mut p = COLOR.get_required(ctx)?;
        correct(
            &c.customer,
            p.done + 1,
            &format!("{}:color:{}", ctx.flow_id(), p.done + 1),
        );
        p.done += 1;
        COLOR.set(ctx, p.clone())?;
        if p.done == c.boxes {
            return Ok(StepDecision::go_to(&AdmitColor, c));
        }
        Ok(StepDecision::go_to(&PauseColor, c))
    }
}
// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Wait one minute or react to a stop request."
#[derive(Default)]
struct PauseColor;
impl Step for PauseColor {
    type Input = Collection;
    fn wait_for(&self, _: &mut Context, _: Collection) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            COLOR_STOP.for_one(),
            Timer::by_duration(Duration::from_secs(60)),
        ]))
    }
    fn execute(&self, _: &mut Context, c: Collection) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(&AdmitColor, c))
    }
}
// The stand-ins perform no external side effects; real services must honor the key.
fn recognize(_: &str, _: u32, _: &str) -> &'static str {
    "recognized"
}
fn correct(_: &str, _: u32, _: &str) -> &'static str {
    "corrected"
}
