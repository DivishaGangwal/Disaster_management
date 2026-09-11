import {test} from 'node:test';
import assert from 'node:assert/strict';
import {polygon,featureCollection} from '@turf/turf';
import {coverage} from './coverage.js';
const square=polygon([[[0,0],[2,0],[2,2],[0,2],[0,0]]]);
const other=polygon([[[5,5],[6,5],[6,6],[5,6],[5,5]]]);
const boundaries=featureCollection([square,other]);
test('administrative selection includes the whole touched region beyond the radius',()=>{const a=coverage([1,1],5,'districts',boundaries);assert.equal(a.regions.length,1);assert.equal(a.contains([1.9,1.9]),true);assert.equal(a.contains([5.5,5.5]),false)});
test('exact circle excludes distant reports in same district',()=>{const a=coverage([1,1],5,'circle',boundaries);assert.equal(a.contains([1,1]),true);assert.equal(a.contains([1.9,1.9]),false)});
test('increasing radius expands selected regions',()=>{assert.equal(coverage([1,1],800,'states',boundaries).regions.length,2)});
test('ocean or outside-data selection is empty',()=>{assert.equal(coverage([-20,-20],5,'districts',boundaries).regions.length,0)});

test('overlapping areas show each report once and respect independent radii',async()=>{
 const {reportsInAreas}=await import('./coverage.js');
 const reports=[{id:'near',coordinates:[1,1]},{id:'far',coordinates:[1.9,1.9]}];
 const small={enabled:true,coverage:coverage([1,1],5,'circle',boundaries)};
 const large={enabled:true,coverage:coverage([1,1],200,'circle',boundaries)};
 assert.deepEqual(reportsInAreas(reports,[small,large]).map(r=>r.id),['near','far']);
 assert.deepEqual(reportsInAreas(reports,[small,{...large,enabled:false}]).map(r=>r.id),['near']);
 assert.deepEqual(reportsInAreas(reports,[{...small,enabled:false}]),[]);
});
test('distant centres include both locations without joining the space between',async()=>{
 const {reportsInAreas}=await import('./coverage.js');
 const reports=[{id:'first',coordinates:[1,1]},{id:'second',coordinates:[5,5]},{id:'between',coordinates:[3,3]}];
 const areas=[[1,1],[5,5]].map(center=>({enabled:true,coverage:coverage(center,10,'circle',boundaries)}));
 assert.deepEqual(reportsInAreas(reports,areas).map(r=>r.id),['first','second']);
});
