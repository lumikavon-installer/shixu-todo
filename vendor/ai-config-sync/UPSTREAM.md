Vendored from ai-config-manager `integrations/rust` at commit
`d09439b71ef5640a12c3f37a36f3f0cf10c81416`.
The manifest omits upstream's standalone workspace and development dependencies.
The local bridge adds an `enabled_by_default` option so the AI credential item can
register disabled until the user explicitly enables it.
The upstream test sources are retained for reference; run the bridge's own test
suite in the upstream repository, where its development dependencies are available.
Application builds and tests consume this crate as a dependency and do not require
an adjacent ai-config-manager checkout.
Upstream: https://github.com/lumikavon-installer/ai-config-manager
