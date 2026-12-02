use super::*;
use oxroute_core::model::Event;
use oxroute_core::presentation::{Mutation, View};

pub async fn show(State(hub): Hubs) -> Result<Json<View>, Failed> {
    Ok(Json(View::new(hub.store.presentation()?)))
}

pub async fn change(State(hub): Hubs, Json(body): Json<Mutation>) -> Result<Json<View>, Failed> {
    let state=hub.store.change_presentation(body)?;
    hub.emit(Event::Sync);
    Ok(Json(View::new(state)))
}
