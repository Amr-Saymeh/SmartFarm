const fs=require('node:fs'),path=require('node:path'),esbuild=require('esbuild');
const home=path.dirname(require.resolve('esbuild/package.json'))+'/..';
const out='../gateway/mobile-tools.cjs';
const bundle=esbuild.buildSync({stdin:{contents:"exports.qr=require('qrcode').toString; exports.push=require('web-push');",resolveDir:process.cwd()},platform:'node',target:'node22',bundle:true,metafile:true,nodePaths:[home],outfile:out,minify:true,legalComments:'inline'});
const names=new Set(Object.keys(bundle.metafile.inputs).map(i=>i.split('node_modules/')[1]?.split('/')[0]).filter(Boolean));
const texts=[];
for(const name of names){
  const dir=path.join(home,name);
  const license=fs.readdirSync(dir).find(s=>/^licen[cs]e(\.(txt|md))?$/i.test(s));
  const pkg=JSON.parse(fs.readFileSync(path.join(dir,'package.json')));
  texts.push(name+' '+pkg.version+' — '+pkg.license+'\n'+(license?fs.readFileSync(path.join(dir,license),'utf8'):pkg.author?.name||''));
}
fs.writeFileSync('../gateway/mobile-tools.LICENSE.txt',texts.join('\n\n'));

