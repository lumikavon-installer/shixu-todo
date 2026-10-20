//! Pure monitor recovery policy, independent of the UI runtime.
use crate::storage::Geometry;

#[derive(Debug, Clone, Copy)]
pub struct MonitorBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Recover disconnected-monitor positions and oversized saved windows. Negative
/// monitor coordinates are valid; arithmetic is widened to avoid imported bounds
/// wrapping. The entire restored rectangle fits on a connected monitor.
pub fn recover_geometry(saved: &Geometry, monitors: &[MonitorBounds]) -> Option<Geometry> {
    let monitor = monitors
        .iter()
        .filter(|m| m.width > 0 && m.height > 0)
        .max_by_key(|m| {
            let left = i64::from(saved.x).max(i64::from(m.x));
            let top = i64::from(saved.y).max(i64::from(m.y));
            let right = (i64::from(saved.x) + i64::from(saved.width))
                .min(i64::from(m.x) + i64::from(m.width));
            let bottom = (i64::from(saved.y) + i64::from(saved.height))
                .min(i64::from(m.y) + i64::from(m.height));
            (right - left).max(0) * (bottom - top).max(0)
        })?;
    let width = saved.width.clamp(320, 7680).min(monitor.width);
    // Leave space for native titlebar/taskbar even when only monitor bounds exist.
    let height = saved.height.clamp(240, 4320).min(
        monitor
            .height
            .saturating_sub(48)
            .max(240)
            .min(monitor.height),
    );
    let x = i64::from(saved.x).clamp(
        i64::from(monitor.x),
        i64::from(monitor.x) + i64::from(monitor.width - width),
    );
    let y = i64::from(saved.y).clamp(
        i64::from(monitor.y),
        i64::from(monitor.y) + i64::from(monitor.height - height),
    );
    Some(Geometry {
        x: x as i32,
        y: y as i32,
        width,
        height,
        maximized: saved.maximized,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn geometry(x: i32, y: i32, width: u32, height: u32) -> Geometry {
        Geometry {
            x,
            y,
            width,
            height,
            maximized: false,
        }
    }
    #[test]
    fn disconnected_monitor_recovers_on_connected_screen() {
        let g = recover_geometry(
            &geometry(5000, 3000, 1440, 960),
            &[MonitorBounds {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            }],
        )
        .unwrap();
        assert_eq!((g.x, g.y, g.width, g.height), (480, 120, 1440, 960));
    }
    #[test]
    fn negative_monitor_coordinates_are_retained() {
        let g = recover_geometry(
            &geometry(-1800, 100, 900, 700),
            &[
                MonitorBounds {
                    x: 0,
                    y: 0,
                    width: 1920,
                    height: 1080,
                },
                MonitorBounds {
                    x: -1920,
                    y: 0,
                    width: 1920,
                    height: 1080,
                },
            ],
        )
        .unwrap();
        assert_eq!((g.x, g.y), (-1800, 100));
    }
    #[test]
    fn oversized_and_extreme_values_cannot_wrap() {
        let g = recover_geometry(
            &geometry(i32::MAX, i32::MIN, u32::MAX, u32::MAX),
            &[MonitorBounds {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
            }],
        )
        .unwrap();
        assert_eq!((g.x, g.y, g.width, g.height), (0, 0, 1280, 672));
    }
    #[test]
    fn empty_monitors_do_not_invent_a_screen() {
        assert!(recover_geometry(&geometry(0, 0, 100, 100), &[]).is_none());
    }
}
