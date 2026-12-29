// What you type in the margin, written by hand: an alphabet of pen strokes, drawn for this app. Each letter is the way a pen
// takes through it, so that typed words become the same ink as written ones, to be rubbed out, exported and moved with their
// text like all the rest. (note.js puts them on a page.) It is a quick hand: letters run into each other where they end close to
// where the next begins, corners are cut as they are at speed, the line wanders, bars and dots come late and land beside.
//
// A letter: strokes parted by /, points by spaces, in units of a tenth of a small letter's height, the line at 0. A point given
// twice is a corner; between the others the pen goes smoothly.

const A = {
  a: '7.5,8.6 5,10 2,8.5 .5,5 1,1.5 3,0 5.5,1.5 7.3,5 7.9,9.6 7.9,9.6 7.6,4 7.9,1 9.3,.2 10,1',
  b: '1.7,19 1.3,10 1,1.4 1,1.4 1.2,5 2.7,8.7 5,10 7.3,8.5 7.7,5 6.5,1.5 4,0 2,.6 1,2',
  c: '7.2,8.2 5.2,10 2.2,8.6 .6,5 1.2,1.6 3.6,0 6,.7 7.4,2',
  d: '7.4,8.4 5,10 2,8.5 .5,5 1,1.5 3,0 5.5,1.4 7.2,5 8.4,19 8.4,19 7.6,8 7.7,2 8.8,.1 9.8,.8',
  e: '1,4.2 4.4,5.6 6.4,7.8 5.6,9.8 3.6,9.6 1.4,7 1,3.4 2.4,.4 4.8,0 7.6,2',
  f: '7.6,17.2 6,19 4,17.2 3.3,11 3,4 2.8,0 / .2,9.6 3,9.9 6.4,10.2',
  g: '7.4,8.6 5,10 2,8.5 .6,5.2 1.2,1.8 3.2,.6 5.6,2 7.2,5.6 7.7,9.8 7.7,9.8 7.4,2 6.8,-5 4,-8 1.2,-6.8 .2,-4.8',
  h: '1.7,19 1.3,9 1,0 1,0 1.3,5 3,8.6 5.2,10 6.8,8.6 6.8,5 6.7,1.6 7.8,.1 8.8,.8',
  ı: '1.6,9.8 1.2,4 1.4,1 2.6,0 3.7,.9',
  ȷ: '3,9.8 2.8,2 2,-5 -.4,-8 -2.4,-6.4',
  k: '1.7,19 1.3,9 1,0 / 6.6,9.8 3.6,6.6 1.3,4.8 1.3,4.8 3.6,4.4 5.2,1.4 7.2,0 8.2,.6',
  l: '1.7,19 1.2,8 1.3,1.6 2.5,0 3.7,.8',
  m: '1.2,9.8 1.2,5 1,0 1,0 1.4,5.4 3,9 4.8,10 6,8.4 5.9,4 5.8,0 5.8,0 6.3,5.6 8,9 9.8,10 11.1,8.4 10.9,4 11,1.3 12.1,0 13.1,.8',
  n: '1.2,9.8 1.2,5 1,0 1,0 1.4,5.2 3.2,8.9 5.3,10 6.8,8.5 6.7,4 6.8,1.3 7.9,0 8.9,.8',
  o: '4.8,9.8 1.9,8.4 .6,5 1.3,1.5 3.6,0 6.4,1.4 7.2,5 6,8.8 4.2,9.8 5.6,8.6 8.4,9.2',
  p: '1.4,9.8 1.2,2 .8,-8 / 1.2,5 2.6,8.7 5,10 7.3,8.5 7.7,5 6.5,1.5 4,0 2,.7 1.2,2',
  q: '7.4,8.6 5,10 2,8.5 .6,5 1.2,1.5 3.2,0 5.6,1.5 7.2,5.4 7.7,9.8 7.7,9.8 7.4,0 7.2,-8 7.2,-8 8.8,-6',
  r: '1,9.8 1.2,5 1,0 1,0 1.4,5 2.6,8.8 4.4,9.8 6.4,8.8',
  s: '6.2,8.6 4.4,10 2.2,9.3 1.7,7.2 3.6,5.4 5.7,3.6 5.4,1 3,0 .6,1.2',
  t: '3,15.5 2.6,7 2.7,1.6 4,0 5.6,.9 / .2,9.8 3,10 6,10.3',
  u: '1.1,9.8 .9,4 1.5,.9 3.4,0 5.6,1.8 7,6 7.2,9.8 7.2,9.8 7,4 7.3,1 8.5,0 9.4,.8',
  v: '.6,9.8 2.2,4 3.6,0 3.6,0 5.6,4.6 7,9.9',
  w: '.6,9.8 1.6,4 2.8,0 2.8,0 4.4,4.4 5.6,8.4 5.6,8.4 6.5,3.6 7.6,0 7.6,0 9.6,4.6 11,9.9',
  x: '.8,9.8 3.8,5 7.4,0 / 7.2,9.9 3.6,4.6 .2,0',
  y: '.9,9.8 1,4.6 2.2,1.6 4.2,1.4 6.2,3.6 7.2,9.8 7.2,9.8 6.9,1 6,-5.4 3.4,-8 .8,-6.6',
  z: '1,9.6 6.8,9.8 6.8,9.8 3.6,5 .6,.2 .6,.2 4,.4 7.4,.2',
  ß: '1,-.4 1.4,10 1.9,16 4,19 6.6,17.4 6.4,14 4,10.6 4.4,8.9 7.2,6.4 7.4,2.6 5,0 3.2,.6',
  æ: '6.6,8.6 4.4,10 1.8,8.5 .5,5 1,1.5 2.8,0 5,1.4 6.4,5 6.8,5.2 9.6,5.8 12,7.6 11.6,9.5 9.6,10 7.4,8.6 6.4,5 7.2,1.4 9.6,0 11.6,.7 12.8,2',
  œ: '7,8.6 4.4,10 1.8,8.6 .6,5 1.3,1.5 3.8,0 6,1.4 7,5 7.2,5.2 10,5.8 12.4,7.6 12,9.5 10,10 7.8,8.6 6.9,5 7.7,1.4 10,0 12,.7 13.2,2',
  ø: '4.6,9.9 1.9,8.6 .6,5 1.3,1.5 3.8,0 6.6,1.4 7.7,5 6.9,8.6 4.4,10.1 3.2,9.6 / 8,11.4 .2,-1.4',
  ł: '1.7,19 1.2,8 1.3,1.6 2.5,0 3.7,.8 / -.6,8 3.6,11.4',
  đ: '7.4,8.4 5,10 2,8.5 .5,5 1,1.5 3,0 5.5,1.4 7.2,5 8.4,19 8.4,19 7.6,8 7.7,2 8.8,.1 9.8,.8 / 5,15 10.6,15.4',
  ð: '3,18.4 6.6,14 7.8,7 6.4,1.6 3.6,0 1.2,1.8 .8,5.6 2.8,9 5.6,9 7.6,6.6 / 3,14.4 8,17.4',
  þ: '1.7,17 1.2,2 .8,-8 / 1.2,5 2.6,8.7 5,10 7.3,8.5 7.7,5 6.5,1.5 4,0 2,.7 1.2,2',
  A: '.2,0 4,9 6.6,17 6.6,17 8.6,8 10.6,0 / 2.4,5.6 9.2,5.8',
  B: '1.6,16.6 1.5,8 1.2,0 / 1.4,16.4 5,17 8,15 7.4,11 4,9.2 1.8,9 1.8,9 6,8.8 9.2,6 8.6,2 5,0 1.2,.2',
  C: '10,14 7.6,17 3.6,15.6 1,9.6 1.4,3.6 4.6,0 8,.8 10.2,3.2',
  D: '1.7,16.6 1.5,8 1.2,0 / .4,16.6 5,16.8 9.4,13.6 10.4,8 8.4,2.4 4,0 1.2,.1',
  E: '9,16.6 1.8,16.6 1.8,16.6 1.6,8 1.3,.2 1.3,.2 9,.3 / 1.7,8.8 7.4,9',
  F: '9,16.7 1.9,16.6 1.9,16.6 1.6,8 1.3,0 / 1.7,8.8 7.2,9',
  G: '10,14.2 7.6,17 3.6,15.6 1,9.6 1.4,3.6 4.6,0 8.4,1.2 10,4.6 10.2,7.6 10.2,7.6 6.2,7.6',
  H: '1.8,17 1.5,8 1.2,0 / 10,17 9.8,8 9.6,0 / 1.5,8.7 9.8,9',
  I: '2,17 1.8,8 1.6,0',
  J: '6,17 6,6 5.2,1.4 2.8,0 .4,2',
  K: '1.8,17 1.5,8 1.2,0 / 9.6,17 5,11 1.6,8 1.6,8 5.6,4.4 10,0',
  L: '1.8,17 1.5,8 1.3,.2 1.3,.2 8.4,.3',
  M: '.8,0 1.6,8 2.4,17 2.4,17 5,9 7,3.6 7,3.6 9.6,10 12,17 12,17 12.4,8 13,0',
  N: '1.2,0 1.5,8 1.8,17 1.8,17 6,8 9.8,0 9.8,0 10,8 10.3,17',
  O: '6.2,17 2.6,15 .8,9 1.8,2.6 5.4,0 9.4,2.2 11,8.4 9.8,14.6 6,17.1 4.6,16.6',
  P: '1.7,16.6 1.5,8 1.2,0 / .6,16.4 5,17 8.6,14.6 8.2,10.4 5,8.2 1.6,8',
  Q: '6.2,17 2.6,15 .8,9 1.8,2.6 5.4,0 9.4,2.2 11,8.4 9.8,14.6 6,17.1 4.6,16.6 / 6.6,4 11,-1.6',
  R: '1.7,16.6 1.5,8 1.2,0 / .6,16.4 5,17 8.6,14.6 8.2,10.4 5,8.2 1.6,8 / 4.8,8.2 7,4 9.8,0',
  S: '8.6,14.6 6.2,17 2.8,16 1.8,12.8 4.6,9.6 8,6.4 8.2,2.4 5,0 1.2,1.8',
  T: '.2,16.6 10.2,16.9 / 5.4,16.8 5.1,8 4.9,0',
  U: '1.4,17 1.1,7 2.4,1.2 5.4,0 8.6,2 9.8,8 10,17',
  V: '.4,17 3,8 5.2,0 5.2,0 8,8 10.4,17',
  W: '.4,17 2,8 4,0 4,0 6.2,8 7.6,13.6 7.6,13.6 9.2,6 10.8,0 10.8,0 13.4,8 15.2,17',
  X: '1,17 5.4,8.4 10.4,0 / 10,17 5,8 .4,0',
  Y: '.6,17 3,11.6 5.4,8.6 / 10,17 6.6,10.4 4.4,5 2.6,0',
  Z: '1,16.6 9.6,16.8 9.6,16.8 5,8.4 .6,.2 .6,.2 9.8,.3',
  Æ: '.2,0 5,10 8.4,17 8.4,17 15,16.8 / 8.6,16.6 8.4,8 8.2,.2 8.2,.2 15,.3 / 2.8,5.8 8.2,6 / 8.4,9 13.4,9.2',
  Œ: '8.6,16.4 6,17 2.6,15 .8,9 1.8,2.6 5.4,0 8.8,.4 / 15,16.8 9,16.8 9,16.8 8.8,8 8.6,.2 8.6,.2 15,.3 / 8.8,8.8 13.6,9',
  Ø: '6.2,17 2.6,15 .8,9 1.8,2.6 5.4,0 9.4,2.2 11,8.4 9.8,14.6 6,17.1 4.6,16.6 / 11,18.6 .6,-1.4',
  Ł: '1.8,17 1.5,8 1.3,.2 1.3,.2 8.4,.3 / -.6,7 5,10.6',
  0: '4.6,15 1.6,12.6 .6,7.4 1.6,2 4.2,0 7,2.4 8,7.6 7,13 4.2,15.1',
  1: '1,11.4 3.6,15 3.6,15 3.4,8 3.3,0',
  2: '1,12 3.4,15 6.8,13.8 6.8,10 3.6,5 .6,.2 .6,.2 4.4,.5 8,.2',
  3: '1.2,13.6 4,15 6.8,13.2 6,9.6 3.4,8.2 3.4,8.2 6.8,7 7.4,3 4.4,0 .8,1.6',
  4: '5,15 2.6,9 .4,4.4 .4,4.4 8.4,4.7 / 6.2,9 6,4 5.9,-.2',
  5: '7.2,14.8 2,14.8 2,14.8 1.5,8.4 1.5,8.4 4.6,9.2 7.4,6.6 6.8,2 3.6,0 .6,1.4',
  6: '6.8,14.6 3.4,11.6 1,6 1.4,1.6 4,0 7,1.8 7.2,5.6 4.6,8 1.9,6.4 1.1,4',
  7: '.8,14.7 7.8,14.9 7.8,14.9 4.8,8 2.8,0',
  8: '6.9,12.6 4.6,15 2,13 2.6,9.8 5.8,7 7.2,3.6 5,0 1.8,.8 1,4 3.4,7.4 6.4,10 6.9,12.6',
  9: '7,11.6 4.6,15 1.6,13.4 1.2,9.6 3.4,7.6 6.2,9.2 7.2,12.6 7.2,12.6 6.8,6 5.4,0',
  '.': '1,.5 1.3,.2',
  ',': '1.4,.8 1.4,-.8 .2,-2.8',
  ':': '1.2,7.6 1.5,7.3 / 1,.5 1.3,.2',
  ';': '1.6,7.6 1.9,7.3 / 1.6,.8 1.5,-.8 .3,-2.8',
  '!': '1.8,17 1.5,8 1.4,4.6 / 1.2,.5 1.5,.2',
  '?': '.8,14 3,17 6.2,15.8 6.2,12.4 3.8,9.4 3.2,4.8 / 3,.5 3.3,.2',
  '-': '.8,6 5.4,6.3',
  '–': '.4,6 8.4,6.3',
  '—': '.4,6 13,6.4',
  '’': '1.7,18.6 1.6,16.8 .6,15.2',
  '‘': '1.6,18.8 .7,17.2 .9,15.4',
  '”': '1.7,18.6 1.6,16.8 .6,15.2 / 4.6,18.6 4.5,16.8 3.5,15.2',
  '“': '1.6,18.8 .7,17.2 .9,15.4 / 4.5,18.8 3.6,17.2 3.8,15.4',
  '„': '1.4,.8 1.4,-.8 .2,-2.8 / 4.3,.8 4.3,-.8 3.1,-2.8',
  '«': '4,8.4 1,5 3.8,1.6 / 7.6,8.4 4.6,5 7.4,1.6',
  '»': '1,8.4 4,5 1.2,1.6 / 4.6,8.4 7.6,5 4.8,1.6',
  '(': '4.4,19.6 1.6,14 1,6 3.4,-3',
  ')': '.6,19.6 3.4,14 3.8,6 1,-3',
  '[': '4,19 1.2,19 1.2,19 1,-2.6 1,-2.6 3.8,-2.6',
  ']': '.4,19 3.2,19 3.2,19 3,-2.6 3,-2.6 .2,-2.6',
  '{': '4.6,19.4 2.4,18 2.4,11 .6,8.6 .6,8.6 2.2,6 2,-1 4,-2.8',
  '}': '.6,19.4 2.8,18 2.8,11 4.6,8.6 4.6,8.6 3,6 3,-1 .8,-2.8',
  '/': '.2,-2 6,18',
  '\\': '.2,18 6,-2',
  '|': '1.4,19 1.2,-3',
  _: '0,-1.6 8,-1.4',
  '*': '3.6,16.6 3.4,9.6 / .6,14.8 6.4,11.4 / 6.4,14.8 .6,11.4',
  '+': '4.2,10.6 4,2 / .2,6.2 8,6.4',
  '=': '.6,8 7.8,8.2 / .6,4.4 7.8,4.6',
  '<': '7.4,10.6 .8,6.4 .8,6.4 7.4,2.2',
  '>': '.8,10.6 7.4,6.4 7.4,6.4 .8,2.2',
  '~': '.6,5.4 2.6,7.4 5.4,5.6 7.6,7.4',
  '^': '.8,13 3.4,17 3.4,17 6,13',
  '&': '9.6,6 6,.8 2.8,0 .8,3 2.4,7 5.8,11 6,15 4,17 2.2,14.6 3.6,9.4 9.8,.2',
  '%': '3,15.6 1,13.4 2,11 4.2,12.4 3.8,15 3,15.6 / 9.4,16 1.4,0 / 8,5 6,3 7,.4 9.2,1.8 8.8,4.4 8,5',
  '#': '4,15.6 2,.4 / 8,15.6 6,.4 / .8,10.6 9.6,11 / .2,5 9,5.4',
  '@': '9,4.6 7,3.6 4.8,5 4.6,9 6.8,11 9,9.6 9,9.6 9,4.6 11,4.4 12.8,8 11,14 6.6,15.8 2.2,13 .6,7 2.4,1 7,-1.6 11,-.4',
  '§': '6.6,15.6 4.6,17.6 2,16.4 2.2,13.6 6,10.8 6.6,8 4.6,6 / 3.4,12.4 1.2,10 1.8,7.4 5.4,4.4 6,1.4 3.6,-1 1,.6',
  '€': '9.6,14 7.2,16.4 3.8,14.6 2,8.4 3.4,1.6 6.8,0 9.4,1.8 / .2,10 7.4,10.2 / 0,6.6 6.8,6.8',
  $: '7.4,13.4 5,15.4 2,14.2 1.6,11 4.4,8.4 7,5.6 6.6,1.8 4,.2 .8,2 / 4.8,18 3.8,-2.4',
  '£': '7.4,14 5.4,16.8 3,15 3.2,8 2.6,2.4 .6,.2 .6,.2 8,.4 / .8,8 6.4,8.2',
  '°': '2.6,18.6 .9,17 1.4,14.6 3.6,14.4 4.3,16.8 2.4,18.7',
  '·': '1.1,8.4 1.4,8.1',
  '…': '1,.5 1.3,.2 / 4.6,.5 4.9,.2 / 8.2,.5 8.5,.2',
  '†': '3,18 2.8,-3 / .2,12.4 5.8,12.6',
  '→': '.4,6 11,6.4 / 7.8,9.6 11.2,6.4 11.2,6.4 7.8,3',
  '←': '11,6.4 .6,6 / 4,9.4 .4,6 .4,6 4,2.8',
  '×': '.8,9.4 6.4,2.6 / 6.4,9.6 .8,2.4',
  '✓': '.4,6 3,1 3,1 9,13',
  α: '8.6,9.6 6.4,4.6 3.8,.6 1.6,1 .6,4.6 1.8,8.8 4.2,10 6.2,7.4 7.2,2.6 8.4,0 9.6,1',
  β: '.6,-8 1.2,4 1.8,14 4.2,19 6.8,17 6.2,12.6 3.6,10.4 3.6,10.4 7,9 7.8,4.4 5.4,.2 2.6,.6 1.4,2.6',
  γ: '.4,9 2,10 3.6,7 4.6,0 4.2,-6 3,-8 2.2,-6 3.6,0 6,5.6 7.8,9.8',
  δ: '7,17 5,19 2.8,17.4 3,14.4 5.8,10.6 7.4,6.4 6.2,1.6 3.4,0 1,2 .8,6 2.6,9.4 5,9.8',
  ε: '6.4,8.4 4,10 1.6,8.6 1.8,6.2 4.2,5.4 4.2,5.4 1.2,4.2 .8,1.6 3,0 6.4,1.6',
  ζ: '1.4,18.6 6.8,18.8 6.8,18.8 2.6,13 .8,7 2,2.6 5,.8 6.4,-2 5.2,-5 3.6,-5.4',
  η: '.4,8.6 1.6,10 2.2,7 1.6,0 1.6,0 2.2,5.4 4,9 6,10 7.2,8.2 7,0 6.6,-8',
  θ: '4.6,19 1.8,16 .8,9.4 1.6,2.4 4,0 6.6,3 7.4,9.6 6.8,16 4.2,19.1 / 1,9.4 7.2,9.8',
  ι: '1.4,9.8 1.1,4 1.4,.9 2.8,0 3.9,1',
  κ: '1.4,9.8 1.2,4 1,0 / 6.4,9.8 3.4,6.4 1.2,5 1.2,5 3.8,4 5.4,1 7.2,.2',
  λ: '.6,17.4 2.2,19 3.6,16 5.4,8 7.6,.6 8.8,.6 / 4.5,11.4 2.6,5 .4,0',
  μ: '1.6,9.8 1.3,1 .6,-8 / 1.3,3 2.4,.4 4.6,.4 6.6,3.6 7.2,9.8 7.2,9.8 7,3 7.6,.4 9,.6',
  ν: '.4,9.2 1.6,9.8 2.4,6 3.2,0 3.2,0 6,4 7,9.8',
  ξ: '1.4,18.6 6.6,18.8 6.6,18.8 3,17 2,14 4.8,11.6 4.8,11.6 1.8,10 .8,5.6 3,2.4 6,.6 6.6,-2.6 4.6,-5.4',
  π: '.4,8.6 2,9.8 8.6,9.9 / 3,9.6 2.6,4 1.8,0 / 6.6,9.8 6.4,4 6.8,.8 8.2,.4',
  ρ: '.4,-8 1,2 2,7.6 4.6,10 7.2,8.6 7.6,4.8 6,1 3.4,0 1.2,1.8',
  σ: '9,9.8 4.6,9.9 4.6,9.9 1.6,8.2 .6,4.4 2,.8 4.6,0 7,2.6 7,6.6 5.2,9.6',
  ς: '6.6,8.6 4.2,10 1.6,7.8 .8,4.4 2.8,1.8 5.4,.6 5.8,-2.4 4,-4.8',
  τ: '.4,8.6 2,9.8 7.4,10 / 4,9.8 3.4,3.4 4,.5 5.6,.6',
  υ: '.4,8.8 1.6,9.8 1.8,5.6 2,1.4 4.2,0 6.6,2.6 7.2,7 6.4,9.8',
  φ: '3.6,9.6 1.2,7.6 .8,3.6 2.8,.4 6,.4 8.4,3.4 8.4,7.6 6.4,10 4.8,8 4.4,0 3.8,-8',
  χ: '.4,8.6 2,9.8 3.6,6 5.6,-4 7.2,-7.8 8.6,-6.8 / 8.2,9.8 4.2,1 .2,-7.8',
  ψ: '.4,8.8 1.6,9.8 1.8,5 3,1 5.4,.2 8,2.6 9,9.8 / 6,15 5,4 4.2,-8',
  ω: '2.4,9.6 .8,6.4 1,1.6 3,0 4.8,2.4 5.2,6 5.2,6 5.6,2 7.6,0 9.8,2.4 10,6.8 8.6,9.8',
  Γ: '9,16.8 1.8,16.6 1.8,16.6 1.6,8 1.3,0',
  Δ: '.4,.2 6,17 6,17 11,.3 11,.3 .4,.2',
  Θ: '6.2,17 2.6,15 .8,9 1.8,2.6 5.4,0 9.4,2.2 11,8.4 9.8,14.6 6,17.1 4.6,16.6 / 3.4,8.6 8.6,8.8',
  Λ: '.4,0 6,17 6,17 10.6,0',
  Ξ: '1,16.6 9.4,16.8 / 2,8.8 8.4,9 / .6,.2 9.8,.3',
  Π: '.6,16.6 11.6,16.9 / 2.4,16.7 2,0 / 9.8,16.8 9.6,0',
  Σ: '9.2,16.7 1.4,16.6 1.4,16.6 5.8,8.6 .8,.2 .8,.2 9.8,.3',
  Φ: '5.8,13.6 1.8,12 .8,8.4 2.6,4.6 5.8,3.6 9.6,5.4 10.6,9 8.8,12.6 5.4,13.7 / 5.9,17.4 5.5,0',
  Ψ: '.6,16 1.6,9 4,5.6 6.4,5.4 9.6,7 11,16.4 / 6.4,17.4 5.8,0',
  Ω: '.6,.3 3.8,.3 3.8,.3 1.2,6 1.6,12.6 5.8,17 9.8,12.8 10.2,6 7.4,.3 7.4,.3 10.8,.3',
};
const SAME = { Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X', ο: 'o', "'": '’', '`': '‘', '"': '”', '‐': '-', '‑': '-', '•': '·', ſ: 'f', Đ: 'D', ʼ: '’', '᾽': '’', '‹': '<', '›': '>' };
// over a letter (from the middle of its top) and under it
const OVER = {
  '\u0301': '-.8,.2 1.4,3.4',
  '\u0300': '-1.4,3.4 .8,.2',
  '\u0302': '-2.2,.4 0,3 0,3 2.2,.4',
  '\u0342': '-2.8,.6 -1.4,2.6 .8,1.4 2.6,3',
  '\u0303': '-2.8,.6 -1.4,2.6 .8,1.4 2.6,3',
  '\u0308': '-1.9,1.6 -1.6,1.3 / 1.7,1.6 2,1.3',
  '\u0313': '-.2,3.6 .8,2.6 -.4,.2',
  '\u0314': '.8,3.6 -.5,2.4 .3,.2',
  '\u0304': '-2.4,1.4 2.4,1.6',
  '\u0306': '-2.2,2.8 0,.8 2.2,2.8',
  '\u0307': '-.1,1.6 .2,1.3',
  '\u030a': '.2,3.4 -1.4,2.2 -.2,.6 1.5,1.6 .1,3.5',
  '\u030b': '-2,.2 -.4,3.2 / .6,.2 2.2,3.2',
  '\u030c': '-2.2,3 0,.6 0,.6 2.2,3',
};
const UNDER = { '\u0327': '0,-.4 .4,-1.6 1.6,-2.8 -.4,-4', '\u0328': '1.6,-.2 .4,-2 1.4,-3.6 2.8,-3', '\u0345': '.1,-2.4 0,-4.8 1,-5', '\u0323': '-.1,-2.2 .2,-2.5', '\u0331': '-2.4,-2.2 2.4,-2' };
const GAP = { space: 6.6, letter: 1.1 };
// (from the end of these the pen goes on into the next letter; of the latter, what follows the first stroke waits)
const ON = new Set('acdehıklmnorstuvwzαεικλμνπτυω');
const LATE = new Set('tfłđ');
const LOW = new Set('adehıklmntuzαεικλμπτ'); // (they end at the foot: only from there up to a tall one)

const parse = (d) => d.split(' / ').map((s) => s.trim().split(/\s+/).map((p) => p.split(',').map(Number)));
const ways = new Map();
const wayOf = (c) => {
  let w = ways.get(c);
  if (!w) ways.set(c, (w = parse(c)));
  return w;
};

/** The pen's way through its points, about a unit and a half at a time (Catmull and Rom's; twice the same point: a corner). */
function smooth(P) {
  const out = [P[0]];
  let part = [P[0]];
  const run = () => {
    for (let i = 0; i < part.length - 1; i++) {
      const [a, b, c, d] = [part[i - 1] || part[i], part[i], part[i + 1], part[i + 2] || part[i + 1]];
      const n = Math.max(2, Math.ceil(Math.hypot(c[0] - b[0], c[1] - b[1]) / 0.8));
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        out.push([0, 1].map((q) => 0.5 * (2 * b[q] + (c[q] - a[q]) * t + (2 * a[q] - 5 * b[q] + 4 * c[q] - d[q]) * t * t + (3 * b[q] - a[q] - 3 * c[q] + d[q]) * t * t * t)));
      }
    }
  };
  for (let i = 1; i < P.length; i++) {
    if (P[i][0] === P[i - 1][0] && P[i][1] === P[i - 1][1]) {
      run();
      part = [P[i]];
    } else part.push(P[i]);
  }
  run();
  return out;
}

/** A letter with whatever is over and under it: { ways: [[x, y]…], w }, or null if it isn't in this alphabet. */
function letter(c) {
  const [base, ...marks] = c.normalize('NFD');
  let ch = SAME[base] || base;
  const over = marks.filter((m) => OVER[m]);
  if (ch === 'i' || ch === 'j') {
    if (!over.length) marks.push((over[0] = '\u0307'));
    ch = ch === 'i' ? 'ı' : 'ȷ';
  }
  if (!A[ch] || marks.some((m) => !OVER[m] && !UNDER[m])) return null;
  const own = wayOf(A[ch]);
  const xs = own.flat().map((p) => p[0]);
  const w = Math.max(...xs);
  const out = own.slice();
  const late = LATE.has(ch) ? 1 : own.length; // (which strokes wait until the word is written)
  const mid = (Math.min(...xs) + w) / 2;
  const big = Math.max(...own.flat().map((p) => p[1]));
  // (before a Greek capital its signs stand on its left)
  const ahead = big > 14 && /\p{Lu}/u.test(base) && /\p{Script=Greek}/u.test(base);
  // breathing and accent side by side, a circumflex over the breathing
  const breath = over.find((m) => m === '\u0313' || m === '\u0314');
  const rest = over.filter((m) => m !== breath);
  const at = (m, dx, dy) => out.push(...wayOf(OVER[m]).map((s) => s.map(([x, y]) => [x + dx, y + dy])));
  const top = ahead ? 13.6 : big + 2;
  const x0 = ahead ? -2.4 - 2.2 * (over.length - 1) : mid + 0.6;
  if (breath) at(breath, x0 - (!ahead && rest.length && rest[0] !== '\u0342' ? 1.7 : 0), top);
  rest.forEach((m, i) => at(m, x0 + (breath && (ahead || m !== '\u0342') ? (ahead ? 2.6 : 1.8) : 0), top + (breath && m === '\u0342' && !ahead ? 3 : 0) + (i && !breath ? 2.6 : 0)));
  for (const m of marks) if (UNDER[m]) out.push(...wayOf(UNDER[m]).map((s) => s.map(([x, y]) => [x + mid, y])));
  return { ways: out, w, late, on: ON.has(ch), low: LOW.has(ch), into: /\p{Ll}/u.test(base) && ch !== 'c', // (a line into a c makes an e of it)
     small: big < 14 || /\p{Ll}/u.test(base), left: ahead && over.length ? 4.2 + 2.2 * (over.length - 1) : 0 };
}

// ------------------------------------------------------------------ letters it hasn't
// A word in another script (Russian, Hebrew, Arabic, Chinese …) is written after the letters this device has: they are drawn
// large, thinned to the line a pen would follow, and that is followed.
const FOREIGN = `"Segoe Print", "Bradley Hand", "Noteworthy", "Hiragino Maru Gothic ProN", "Kaiti SC", "KaiTi", system-ui, sans-serif`;
const EM = 72;
let sheet = null;
function traced(word) {
  sheet ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const font = `${EM}px ${FOREIGN}`;
  sheet.font = font;
  const wide = Math.ceil(sheet.measureText(word).width);
  const W = (sheet.canvas.width = Math.min(4000, wide + 24));
  const H = (sheet.canvas.height = Math.round(EM * 1.7));
  sheet.font = font;
  sheet.textBaseline = 'alphabetic';
  sheet.fillText(word, 12, EM * 1.15);
  const px = sheet.getImageData(0, 0, W, H).data;
  const on = new Uint8Array(W * H);
  for (let i = 0; i < on.length; i++) on[i] = px[4 * i + 3] > 110 ? 1 : 0;
  // (Zhang and Suen's thinning)
  const ring = [-W, -W + 1, 1, W + 1, W, W - 1, -1, -W - 1];
  for (let more = true, turn = 0; more || turn % 2; turn++) {
    const off = [];
    for (let y = 1; y < H - 1; y++)
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (!on[i]) continue;
        const p = ring.map((d) => on[i + d]);
        const n = p.reduce((s, v) => s + v, 0);
        if (n < 2 || n > 6) continue;
        let t = 0;
        for (let k = 0; k < 8; k++) if (!p[k] && p[(k + 1) % 8]) t++;
        if (t !== 1) continue;
        const [N, , E, , S, , O] = p;
        if (turn % 2 ? !(N && E && O) && !(N && S && O) : !(N && E && S) && !(E && S && O)) off.push(i);
      }
    for (const i of off) on[i] = 0;
    more = off.length > 0;
  }
  const next = (i) => ring.map((d) => i + d).filter((j) => on[j]);
  const out = [];
  const u = 27 / EM; // (its letters as large as ours)
  const follow = (i) => {
    const way = [i];
    on[i] = 0;
    for (let j = next(i); j.length; j = next(way[way.length - 1])) {
      const l = way[way.length - 1];
      const b = way[Math.max(0, way.length - 5)];
      const go = [(l % W) - (b % W), Math.floor(l / W) - Math.floor(b / W)];
      j.sort((p, q) => ((q % W) - (l % W)) * go[0] + (Math.floor(q / W) - Math.floor(l / W)) * go[1] - (((p % W) - (l % W)) * go[0] + (Math.floor(p / W) - Math.floor(l / W)) * go[1]));
      way.push(j[0]);
      on[j[0]] = 0;
    }
    if (way.length > 3) out.push(way.filter((_, k) => !(k % 4) || k === way.length - 1).map((q) => [((q % W) - 12) * u, (EM * 1.15 - Math.floor(q / W)) * u]));
    else if (way.length) out.push([[((i % W) - 12) * u, (EM * 1.15 - Math.floor(i / W)) * u], [((i % W) - 11.4) * u, (EM * 1.15 - Math.floor(i / W)) * u]]);
  };
  // from the ends first, then what goes round
  for (let i = 0; i < on.length; i++) if (on[i] && next(i).length === 1) follow(i);
  for (let i = 0; i < on.length; i++) if (on[i]) follow(i);
  return { ways: out, w: wide * u, left: 0, plain: true };
}

const glyphs = new Map();
/** A word in pieces: [{ c, ways, w, left }], every letter by itself, or the whole of it if it is in another script. */
function pieces(word) {
  const cs = word.match(/\P{M}\p{M}*/gu) || [];
  const got = cs.map((c) => {
    if (!glyphs.has(c)) glyphs.set(c, letter(c));
    return glyphs.get(c);
  });
  if (got.every(Boolean)) return got.map((g, i) => ({ ...g, n: cs[i].length }));
  if (!glyphs.has(word)) glyphs.set(word, traced(word));
  return [{ ...glyphs.get(word), n: word.length }];
}

/**
 * Lay a text out by hand. wide: how much room there is (units). → { ways: [[[x, y]…]…], at: where the pen stands before each
 * letter and after the last [x, line], lines, w }. y goes up from the first line's foot; the lines are LEAD apart.
 */
export const LEAD = 27;
const LEAN = 0.27;
/** The same way, as a hand in a hurry takes it: its corners cut (`cut` units about each point), a point every unit and a half. */
function hurried(P, cut) {
  const at = [0];
  for (let i = 1; i < P.length; i++) at.push(at[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
  const long = at[at.length - 1];
  if (long < 2) return P;
  const n = Math.max(3, Math.round(long / 1.5));
  const out = [];
  for (let k = 0; k <= n; k++) {
    const d = (long * k) / n;
    const c = Math.min(cut, d, long - d); // (it begins and ends where it did)
    let [x, y, sum] = [0, 0, 0];
    for (let i = 0; i < P.length; i++) {
      const q = Math.abs(at[i] - d) / (c + 0.45);
      if (q >= 2) continue;
      const w = Math.exp(-1.6 * q * q);
      x += w * P[i][0];
      y += w * P[i][1];
      sum += w;
    }
    if (sum) out.push([x / sum, y / sum]);
  }
  return out;
}

export function write(text, wide) {
  const out = [];
  const at = [];
  let line = 0;
  let x = 0;
  let most = 0;
  let k = 0; // (which letter it is: no two alike)
  let word = 0;
  const drift = (n) => {
    const s = Math.sin(n * 12.9898 + 4.1) * 43758.5453;
    return 2 * (s - Math.floor(s)) - 1; // −1 … 1, always the same for the same n
  };
  // (what wanders slowly along the line)
  const roam = (t, n) => {
    const i = Math.floor(t);
    const f = t - i;
    const e = f * f * (3 - 2 * f);
    return drift(i + 97 * n) * (1 - e) + drift(i + 1 + 97 * n) * e;
  };
  text = text.normalize('NFC');
  for (const part of text.match(/\n|[^\S\n]+|[^\s]+/g) || []) {
    if (part === '\n') {
      at.push([x, line]);
      line++;
      x = 0;
      continue;
    }
    if (/^\s/.test(part)) {
      for (const _ of part) {
        at.push([x, line]);
        x += GAP.space * (1 + 0.16 * drift(k + 5));
      }
      continue;
    }
    const gs = pieces(part);
    const w = gs.reduce((s, g) => s + g.left + g.w + GAP.letter, 0);
    if (x > 0 && x + w > wide + 4) {
      line++;
      x = 0;
    }
    word++;
    const big = 1 + 0.06 * drift(word * 11 + 3);
    const lean = LEAN + 0.045 * drift(word * 17 + 5);
    const lift = 0.9 * drift(word * 23 + 1);
    let run = null; // the stroke the pen is on, and may go on with
    let low = false;
    const late = [];
    gs.forEach((g, nth) => {
      if (x > 0 && x + g.w > wide + 4) {
        // (a word longer than the line)
        out.push([[x, lift + 5.6 - line * LEAD], [x + 3.4, lift + 6 - line * LEAD]]);
        line++;
        x = 0;
        run = null;
      }
      k++;
      // the further into a word, the flatter and the wider
      const tired = Math.min(0.14, 0.022 * nth);
      const high = big * (1 + 0.085 * drift(k)) * (1 - (g.small ? tired : 0));
      const broad = (g.plain ? 1 : 0.9) * big * (1 + 0.1 * drift(k * 7 + 4) + 0.6 * tired);
      const slant = lean + 0.035 * drift(k * 3 + 1);
      const from = x + g.left;
      const foot = lift + 0.45 * drift(k * 5 + 2) + 0.9 * roam((x + 60 * line) / 30, 1) + 0.012 * x - line * LEAD;
      const put = (P, dx = 0, dy = 0) => P.map(([a, b]) => {
        const s = (a + 0.7 * b + 13 * k) / 7;
        return [from + (a + dx) * broad + (g.plain ? 0 : slant * b) + 0.42 * roam(s, 2), foot + (b + dy) * high + 0.42 * roam(s, 3)];
      });
      g.ways.forEach((q, i) => {
        if (g.plain) return void out.push(put(q));
        const shake = 0.4;
        const P = smooth(q.map(([a, b], n) => (n && n < q.length - 1 && !(q[n - 1][0] === a && q[n - 1][1] === b) && !(q[n + 1][0] === a && q[n + 1][1] === b) ? [a + shake * drift(k * 31 + n), b + shake * drift(k * 37 + n)] : [a, b])));
        if (i >= g.late) {
          // a bar is drawn long, on its way to the next letter; a dot lands to the right of where it belongs, or becomes a dash
          const flat = q.length < 4 && Math.abs(q[0][1] - q[q.length - 1][1]) < 1.4;
          const dot = q.length === 2 && Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]) < 1;
          const far = 0.5 + 0.9 * (drift(k * 41 + i) + 1);
          let L = P;
          const alone = g.ways.length - g.late < 2; // (two dots stay two)
          if (dot && g.w > 2 && !g.left) L = [P[0], [P[0][0] + (alone ? 0.5 + 0.5 * far : 0.4), P[0][1] - (alone ? 0.2 + 0.3 * far : 0.5)]];
          else if (flat && !dot && nth < gs.length - 1) L = P.map(([a, b], n) => [a + (n / (P.length - 1)) * 1.8 * far, b + (n / (P.length - 1)) * 0.5 * far]);
          late.push(put(L, dot ? 0.6 * far : 0.3 * far, 0.5 * drift(k * 43 + i)));
          return;
        }
        const now = put(P);
        // on from the letter before, if that isn't far, and often enough
        const last = run && run[run.length - 1];
        const [a, b] = now[0];
        const near = last && g.into && (low || b - last[1] < 11) && a - last[0] > -2.5 && Math.hypot(a - last[0], b - last[1]) < (b - last[1] > 13 ? 21 : 13);
        if (i === 0 && near && drift(k * 47) < (b - last[1] > 13 ? -0.1 : 0.62)) run.push(...[0.35, 0.7].map((t) => [last[0] + (a - last[0]) * t + (1 - t) * 0.6, last[1] + (b - last[1]) * t * t * (1.7 - 0.7 * t)]), ...now);
        else out.push((run = now));
      });
      if (!g.on || g.plain) run = null;
      else if (g.ways.length > 1) run = out[out.length - 1];
      low = g.low;
      for (let i = 0; i < g.n; i++) at.push([x + ((g.left + g.w * 0.9) * i) / g.n, line]);
      x = from + g.w * broad + GAP.letter * (1 + 0.5 * drift(k * 13));
      most = Math.max(most, x);
    });
    out.push(...late);
  }
  at.push([x, line]);
  return { ways: out.map((P) => hurried(P, 0.95)), at, lines: line + 1, w: most };
}

/** How long the longest word is. */
export function longest(text) {
  let most = 1;
  for (const part of text.normalize('NFC').match(/\S+/g) || []) most = Math.max(most, pieces(part).reduce((s, g) => s + g.left + g.w + GAP.letter, 0));
  return most;
}

/** How hard the pen presses along a way: 0 … 1. */
export function pressures(P) {
  const n = P.length;
  if (Math.hypot(P[n - 1][0] - P[0][0], P[n - 1][1] - P[0][1]) < 0.6 && n < 5) return P.map(() => 0.95); // (a dot)
  if (n < 3) return P.map(() => 0.62);
  return P.map((p, i) => {
    const [a, b] = [P[Math.max(0, i - 1)], P[Math.min(n - 1, i + 1)]];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const down = (a[1] - b[1]) / d; // 1 down … −1 up
    // (set down firmly, and gone before it is lifted)
    const end = Math.min(1, 0.72 + 0.14 * i, 0.34 + 0.2 * (n - 1 - i));
    return (0.47 + 0.2 * down) * end;
  });
}
