pub mod ai;
pub mod config_sync;
#[cfg(feature = "desktop")]
mod autostart;
#[cfg(feature = "desktop")]
mod desktop;
pub mod reminders;
pub mod reminder_sound;
pub mod storage;
pub mod startup;
pub mod window_state;
pub mod xdg_autostart;
#[cfg(feature = "desktop")]
pub use desktop::run;
