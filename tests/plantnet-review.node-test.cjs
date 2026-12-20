const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { cropPlantTarget } = require("../src/services/planting-photo-assessment.service");
const { needsPlantNet } = require("../src/services/plantnet-review.service");

test("crop follows the clamped 68 percent viewfinder and preserves original", async () => {
  const original = await sharp({create:{width:1000,height:800,channels:3,background:"green"}}).png().toBuffer();
  const result = await cropPlantTarget({buffer:original,contentType:"image/png"}, {x:0,y:1});
  const meta = await sharp(result.buffer).metadata();
  assert.equal(meta.width,680);
  assert.equal(meta.height,544);
  assert.equal((await sharp(original).metadata()).width,1000);
  assert.equal(await cropPlantTarget({buffer:original}, null),null);
});

test("only low uncertainty with a suggestion and no review flags skips fallback", () => {
  const good = {status:"completed",identificationUncertainty:"low",speciesSuggestions:["Neem"],flags:[]};
  assert.equal(needsPlantNet(good),false);
  for (const change of [{identificationUncertainty:"unknown"},{flags:["multiple_plants_visible"]},{speciesSuggestions:[]},{status:"unavailable"}])
    assert.equal(needsPlantNet({...good,...change}),true);
});

test("Gemini receives cropped current and reference images", async () => {
  const { createPlantingPhotoAssessor } = require("../src/services/planting-photo-assessment.service");
  const original = await sharp({create:{width:1000,height:800,channels:3,background:"green"}}).png().toBuffer();
  const db = {
    collection: () => ({ doc: () => ({}) }),
    runTransaction: fn => fn({ get: async () => ({exists:false}), set: () => {} }),
  };
  let images;
  const assess = createPlantingPhotoAssessor({ db, env:{PLANTING_AI_ENABLED:"true",GEMINI_API_KEY:"test"},
    fetchImpl: async (_, options) => {
      images = JSON.parse(options.body).contents[0].parts.filter(p => p.inline_data);
      return {ok:true,json:async () => ({candidates:[{content:{parts:[{text:JSON.stringify({
        visiblePlant:true,imageQuality:"good",speciesSuggestions:["Neem"],identificationUncertainty:"low"
      })}]}}]})};
    }});
  await assess({photos:[{buffer:original,contentType:"image/png",reference:true},
    {buffer:original,contentType:"image/png"}],baseline:{selectedTargetPoint:{x:.2,y:.8}}});
  assert.equal(images.length,2);
  for (const image of images) {
    const meta = await sharp(Buffer.from(image.inline_data.data,"base64")).metadata();
    assert.equal(meta.width,680);
    assert.equal(meta.height,544);
  }
});
