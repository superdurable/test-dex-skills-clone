mod flow;
mod service;

fn main() {
    tracing_subscriber::fmt().init();
    service::run();
}
