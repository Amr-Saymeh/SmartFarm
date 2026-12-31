const fs = require('node:fs')
const path = require('node:path')
const sharp = require('sharp')
const folder = path.join(path.dirname(require.resolve('esbuild/package.json')), '..','lucide-static')
const names = 'sprout leaf link-2 house bell settings-2 cloud-off triangle-alert plus check circle-check circle-alert chevron-down chevron-right x droplet droplets sun thermometer wind waves cloud-rain gauge flower-2 shovel lightbulb fan power circle-pause play refresh-cw wifi-off flask-conical bell-ring arrow-right unplug qr-code download smartphone share lock-keyhole wheat salad cherry layers pipette tractor fence icons'.split(' ').filter(n=>n!=='icons')
const symbols=names.map(name=>{
  const svg = fs.readFileSync(path.join(folder,'icons',name+'.svg'),'utf8')
  return '<symbol id="'+name+'" viewBox="0 0 24 24">'+svg.split(/<svg\b[^>]*>/)[1].split('</svg>')[0]+'</symbol>'
})
fs.writeFileSync('public/icons.svg','<svg xmlns="http://www.w3.org/2000/svg">'+symbols.join('\n')+'</svg>')
fs.copyFileSync(path.join(folder,'LICENSE'),'public/lucide-license.txt')
const logo='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="512" height="512"><rect width="96" height="96" fill="#182d23"/><g fill="none" stroke="#d2e6b0" stroke-linejoin="round" stroke-width="5" stroke-linecap="round"><path d="M48 69V49C48 31 55 21 76 21C76 38 68 49 48 49ZM48 58Q20 58 20 33Q48 33 48 58Z"/><path stroke="#eac077" d="M31 72h34"/></g></svg>'
fs.writeFileSync('public/logo.svg',logo)
for (const s of [180,192,512]) sharp(Buffer.from(logo)).resize(s).png().toFile('public/icon-'+s+'.png').catch(err=>{console.error(err);process.exitCode=1})
