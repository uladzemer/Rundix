// Scrolling voice bars. Levels from 0 to 1 arrive about ten times a second.
globalThis.WorkbenchDictationWaveform=function() {
  const STEP=4,BAR=2,EVERY=100;
  const element=document.createElement('canvas'),reduced=matchMedia('(prefers-reduced-motion: reduce)');
  element.className='dictation-waveform';
  element.setAttribute('aria-hidden','true');
  let levels=[],pushed=0,frame=0;
  const still=()=>reduced.matches || document.documentElement.dataset.controlMotion==='off';
  function draw() {
    const width=element.clientWidth,height=element.clientHeight,scale=devicePixelRatio || 1;
    if(!width || !height)return;
    if(element.width!==Math.round(width*scale) || element.height!==Math.round(height*scale)){
      element.width=Math.round(width*scale);
      element.height=Math.round(height*scale);
    }
    const context=element.getContext('2d');
    context.setTransform(scale,0,0,scale,0,0);
    context.clearRect(0,0,width,height);
    context.fillStyle=getComputedStyle(element).color;
    // Between two levels the bars glide by one step. The newest enters at the right edge.
    const shift=still()?1:Math.min(1,(performance.now()-pushed)/EVERY);
    for(let index=0;;index++){
      const x=width-(index+shift)*STEP;
      if(x<0)break;
      const level=levels[levels.length-1-index],size=Math.max(BAR,(level || 0)*height);
      context.globalAlpha=level===undefined?.35:1;
      context.beginPath();
      context.roundRect(x,(height-size)/2,BAR,size,BAR/2);
      context.fill();
    }
  }
  function loop() {
    draw();
    frame=requestAnimationFrame(loop);
  }
  function stop() {
    cancelAnimationFrame(frame);
    frame=0;
  }
  return {
    element,stop,draw,
    start() {
      stop();
      levels=[];
      pushed=performance.now();
      if(still())draw();
      else loop();
    },
    push(level) {
      levels.push(level);
      if(levels.length>1000)levels.splice(0,500);
      pushed=performance.now();
      if(!frame)draw();
    }
  };
};
