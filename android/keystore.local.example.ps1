# Copy this file to "android\keystore.local.ps1" (gitignored!) and fill in your real values.
# NEVER commit keystore.local.ps1 or any .jks / KEYSTORE_BASE64 file to Git!

$env:JA11_KEYSTORE_PATH = "C:\Users\lhoan\AndroidKeystores\hoanfnho7-release.jks"
$env:JA11_KEY_ALIAS     = "YOUR_KEY_ALIAS"
$env:JA11_KEYSTORE_PASS = "YOUR_KEYSTORE_PASSWORD"
$env:JA11_KEY_PASS      = "YOUR_KEY_PASSWORD"
