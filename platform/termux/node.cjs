// Android starts ELF executables through linker64. Node's child/test launchers
// need the actual Node path rather than treating linker64 as Node itself.
if (process.platform === 'android' && /\/linker(?:64)?$/.test(process.execPath)) {
  const path = (process.env.PREFIX || '/data/data/com.termux/files/usr') + '/bin/node';
  if (require('node:fs').existsSync(path)) process.execPath = path;
}
