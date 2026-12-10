// Builds img/world.svg (land outlines of the real world, Natural Earth data via the
// "world-atlas" npm package) used by the route cards on the landing page.
//
//   npm install world-atlas topojson-client   (in any scratch folder)
//   node tools/make-world-map.js <that folder>/node_modules
//
// Projection: equirectangular, 10 units per degree -> 3600 x 1800.
const fs = require('fs');
const path = require('path');
const modules = path.resolve(process.argv[2] || 'node_modules');
const topojson = require(path.join(modules, 'topojson-client'));
const topo = JSON.parse(fs.readFileSync(path.join(modules, 'world-atlas', 'land-110m.json'), 'utf8'));
const land = topojson.feature(topo, topo.objects.land);

const pt = ([lon, lat]) => `${Math.round((lon + 180) * 10)} ${Math.round((90 - lat) * 10)}`;
let d = '';
for (const f of land.features || [land]) {
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    for (const poly of polys) {
        for (const ring of poly) {
            if (ring.length < 4) continue;
            d += 'M' + ring.map(pt).join('L') + 'Z';
        }
    }
}
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 3600 1800"><path id="land" d="${d}"/></svg>\n`;
fs.writeFileSync(path.join(__dirname, '..', 'img', 'world.svg'), svg);
console.log('img/world.svg', Math.round(svg.length / 1024) + ' KB');
