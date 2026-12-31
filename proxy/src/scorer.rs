use crate::BoxError;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::http::uri::Authority;
use hyper::{Method, Request, StatusCode};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::IpAddr;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(1);
const MAX_ANSWER: usize = 4 * 1024 * 1024;

/// Asks the model worker. Without an answer the caller goes on with the rules alone.
#[derive(Clone)]
pub struct Scorer {
    client: Client<HttpConnector, Full<Bytes>>,
    worker: Authority,
}

#[derive(Serialize)]
struct Question<'a> {
    features: Vec<&'a [f64; 8]>,
}

#[derive(Deserialize)]
struct Answer {
    scores: Vec<f64>,
}

impl Scorer {
    pub fn new(worker: Authority) -> Self {
        Self {
            client: Client::builder(TokioExecutor::new()).build_http(),
            worker,
        }
    }

    pub async fn score(
        &self,
        clients: &[(IpAddr, [f64; 8], usize)],
    ) -> Result<HashMap<IpAddr, f64>, BoxError> {
        let question = Question {
            features: clients.iter().map(|(_, features, _)| features).collect(),
        };
        let body = serde_json::to_vec(&question)?;
        let (status, answer) =
            tokio::time::timeout(TIMEOUT, post_json(&self.client, &self.worker, "/score", body)).await??;
        if status != StatusCode::OK {
            return Err(format!("the model worker answered {status}").into());
        }
        let scores = serde_json::from_slice::<Answer>(&answer)?.scores;
        if scores.len() != clients.len() || scores.iter().any(|s| !(0.0..=1.0).contains(s)) {
            return Err("the model worker sent scores that do not fit the question".into());
        }
        Ok(clients.iter().map(|(ip, _, _)| *ip).zip(scores).collect())
    }
}

pub async fn post_json(
    client: &Client<HttpConnector, Full<Bytes>>,
    server: &Authority,
    path: &str,
    body: Vec<u8>,
) -> Result<(StatusCode, Bytes), BoxError> {
    let request = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{server}{path}"))
        .header("content-type", "application/json")
        .body(Full::from(body))?;
    let response = client.request(request).await?;
    let status = response.status();
    let body = Limited::new(response.into_body(), MAX_ANSWER).collect().await?;
    Ok((status, body.to_bytes()))
}
