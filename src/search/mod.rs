pub mod history;
pub(crate) mod http;
pub mod protocol;
pub mod sources;
pub mod trends;
#[derive(Debug)]
pub struct Unavailable;
#[cfg(test)]
mod http_tests;
#[cfg(test)]
mod protocol_tests;
