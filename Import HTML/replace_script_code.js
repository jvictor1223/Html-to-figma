const fs = require('fs');
let code = fs.readFileSync('C:\\Users\\João Calixto\\Desktop\\Claude\\Plugin\\Import HTML\\code.js', 'utf8');

// Update applyFills to support imageHash
code = code.replace(
/\} else if \(layer\.type === 'image' && layer\.bytes && layer\.bytes\.length\) \{\s+try \{\s+var img = figma\.createImage\(layer\.bytes\);\s+fills\.push\(\{ type: 'IMAGE', imageHash: img\.hash, scaleMode: scaleMode \}\);\s+\} catch \(e\) \{\}\s+\}/,
`} else if (layer.type === 'image') {
        if (layer.imageHash) {
          fills.push({ type: 'IMAGE', imageHash: layer.imageHash, scaleMode: scaleMode });
        } else if (layer.bytes && layer.bytes.length) {
          try {
            var img = figma.createImage(layer.bytes);
            fills.push({ type: 'IMAGE', imageHash: img.hash, scaleMode: scaleMode });
          } catch (e) {}
        }
      }`
);

code = code.replace(
/if \(styles\.bgImageBytes && styles\.bgImageBytes\.length\) \{\s+try \{\s+var img2 = figma\.createImage\(styles\.bgImageBytes\);\s+fills\.push\(\{ type: 'IMAGE', imageHash: img2\.hash, scaleMode: scaleMode \}\);\s+\} catch \(e\) \{\}\s+\}/,
`if (styles.bgImageHash) {
      fills.push({ type: 'IMAGE', imageHash: styles.bgImageHash, scaleMode: scaleMode });
    } else if (styles.bgImageBytes && styles.bgImageBytes.length) {
      try {
        var img2 = figma.createImage(styles.bgImageBytes);
        fills.push({ type: 'IMAGE', imageHash: img2.hash, scaleMode: scaleMode });
      } catch (e) {}
    }`
);


// Update import-images handler to parse immediately
code = code.replace(
/if \(msg\.type === 'import-images'\) \{\n    if \(!_session \|\| _session\.sessionId !== msg\.sessionId\) return;\n\n    var images = msg\.images \|\| \{\};\n    var keys = Object\.keys\(images\);\n    for \(var ki = 0; ki < keys\.length; ki\+\+\) \{\n      _session\.imageMap\[keys\[ki\]\] = images\[keys\[ki\]\];\n      _session\.receivedImages\+\+;\n    \}\n\n    return;\n  \}/,
`if (msg.type === 'import-images') {
    if (!_session || _session.sessionId !== msg.sessionId) return;

    var images = msg.images || {};
    var keys = Object.keys(images);
    for (var ki = 0; ki < keys.length; ki++) {
      var refId = keys[ki];
      try {
        var imgObj = figma.createImage(images[refId]);
        _session.imageMap[refId] = imgObj.hash;
      } catch (e) {}
      _session.receivedImages++;
    }

    return;
  }`
);

// Update injectImagesIntoNode
code = code.replace(
/if \(ir\._imageRef && imageMap\[ir\._imageRef\]\) \{\n    try \{\n      var img = figma\.createImage\(imageMap\[ir\._imageRef\]\);\n      var scaleMode = ir\.scaleMode \|\| 'FILL';\n      figmaNode\.fills = \[\{ type: 'IMAGE', imageHash: img\.hash, scaleMode: scaleMode \}\];\n      \/\/ Remove placeholder name prefix if it was set\n      if \(figmaNode\.name && figmaNode\.name\.indexOf\('\\[IMG\\]'\) === 0\) \{\n        var label = \(ir\.src \|\| ''\)\.split\('\/'\)\.pop\(\)\.split\('\?'\)\[0\]\.substring\(0, 50\) \|\| 'image';\n        figmaNode\.name = label;\n      \}\n    \} catch \(e\) \{\}\n  \}/,
`if (ir._imageRef && imageMap[ir._imageRef]) {
    try {
      var hash = imageMap[ir._imageRef];
      var scaleMode = ir.scaleMode || 'FILL';
      figmaNode.fills = [{ type: 'IMAGE', imageHash: hash, scaleMode: scaleMode }];
      if (figmaNode.name && figmaNode.name.indexOf('[IMG]') === 0) {
        var label = (ir.src || '').split('/').pop().split('?')[0].substring(0, 50) || 'image';
        figmaNode.name = label;
      }
    } catch (e) {}
  }`
);

code = code.replace(
/if \(layer\._imageRef && imageMap\[layer\._imageRef\]\) \{\n          layer\.bytes = imageMap\[layer\._imageRef\];\n          \/\/ Re-apply fills to incorporate the new bytes\n          try \{ applyFills\(figmaNode, ir\.styles\); \} catch \(e\) \{\}\n        \}/,
`if (layer._imageRef && imageMap[layer._imageRef]) {
          layer.imageHash = imageMap[layer._imageRef];
          try { applyFills(figmaNode, ir.styles); } catch (e) {}
        }`
);

code = code.replace(
/if \(s\._bgImageRef && imageMap\[s\._bgImageRef\]\) \{\n      s\.bgImageBytes = imageMap\[s\._bgImageRef\];\n      try \{ applyFills\(figmaNode, ir\.styles\); \} catch \(e\) \{\}\n    \}/,
`if (s._bgImageRef && imageMap[s._bgImageRef]) {
      s.bgImageHash = imageMap[s._bgImageRef];
      try { applyFills(figmaNode, ir.styles); } catch (e) {}
    }`
);


fs.writeFileSync('C:\\Users\\João Calixto\\Desktop\\Claude\\Plugin\\Import HTML\\code.js', code);
console.log('code.js modified');
