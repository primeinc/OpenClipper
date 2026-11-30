#[cfg(windows)]
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
};

/// Probe real D3D12 hardware without creating a device. Software adapters and
/// remote/basic display adapters that cannot create a D3D12 device are excluded.
/// Adapted from microsoft/windows-rs@65f10c6f1252ca5398cbfa61ef95ccfe61fdb85d,
/// crates/samples/windows/direct3d12/src/main.rs::get_hardware_adapter.
#[cfg(windows)]
pub(crate) fn has_d3d12_hardware_adapter() -> bool {
    use windows::Win32::Graphics::{
        Direct3D::D3D_FEATURE_LEVEL_11_0,
        Direct3D12::{D3D12CreateDevice, ID3D12Device},
    };

    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return false;
    };
    for index in 0..32u32 {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(index) }) else {
            break;
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
            continue;
        }
        if unsafe {
            D3D12CreateDevice(
                &adapter,
                D3D_FEATURE_LEVEL_11_0,
                std::ptr::null_mut::<Option<ID3D12Device>>(),
            )
        }
        .is_ok()
        {
            return true;
        }
    }
    false
}

/// Select the hardware adapter with the most dedicated VRAM. sherpa-onnx
/// otherwise hard-codes DirectML device 0, often the integrated GPU.
#[cfg(windows)]
pub fn configure_preferred_adapter() {
    const ENV_KEY: &str = "OPEN_CLIPPER_DIRECTML_DEVICE_ID";
    if let Ok(value) = std::env::var(ENV_KEY) {
        if value.parse::<u32>().is_ok() {
            log::info!("Parakeet DirectML: using configured adapter index {value}");
            return;
        }
    }

    let factory = match unsafe { CreateDXGIFactory1::<IDXGIFactory1>() } {
        Ok(factory) => factory,
        Err(error) => {
            log::warn!("Parakeet DirectML: cannot enumerate adapters ({error})");
            return;
        }
    };

    let mut selected: Option<(u32, usize, String)> = None;
    for index in 0..32u32 {
        let adapter = match unsafe { factory.EnumAdapters1(index) } {
            Ok(adapter) => adapter,
            Err(_) => break,
        };
        let desc = match unsafe { adapter.GetDesc1() } {
            Ok(desc) => desc,
            Err(error) => {
                log::warn!("Parakeet DirectML: cannot inspect adapter {index} ({error})");
                continue;
            }
        };
        if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
            continue;
        }
        let name = String::from_utf16_lossy(&desc.Description)
            .trim_end_matches('\0')
            .trim()
            .to_owned();
        let vram = desc.DedicatedVideoMemory;
        if selected
            .as_ref()
            .is_none_or(|(_, best_vram, _)| vram > *best_vram)
        {
            selected = Some((index, vram, name));
        }
    }

    if let Some((index, vram, name)) = selected {
        std::env::set_var(ENV_KEY, index.to_string());
        log::info!(
            "Parakeet DirectML: selected adapter index={index} name={name:?} dedicated_vram_mib={}",
            vram / (1024 * 1024)
        );
    } else {
        log::warn!(
            "Parakeet DirectML: no hardware adapter found; sherpa-onnx will use its default"
        );
    }
}

#[cfg(not(windows))]
pub fn configure_preferred_adapter() {}
