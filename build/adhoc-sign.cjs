// Firma ad-hoc del bundle macOS (gratis, senza account Apple).
// Senza firma valida macOS segna l'app come «revocata» e la toglie appena si apre:
// electron-builder modifica il binario di Electron e la firma originale non torna più.
const { execFileSync } = require('child_process')
const { join } = require('path')

exports.default = async function (context) {
  if (context.electronPlatformName !== 'darwin') return
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', app], { stdio: 'inherit' })
}
