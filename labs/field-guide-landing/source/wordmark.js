function writeWordmark(link){
  const reduce=matchMedia('(prefers-reduced-motion: reduce)'),svg=link.querySelector('.mark-svg'),stylus=svg.querySelector('.mark-stylus');
  const letters=[...svg.querySelectorAll('g[data-letter]')].map((g,i)=>{
    const route=g.querySelector('mask path'),glyph=g.querySelector('.mark-letter'),length=route.getTotalLength(),x=g.transform.baseVal.getItem(0).matrix.e;
    return {route,glyph,length,x,i};
  });
  const total=letters.reduce((s,v)=>s+v.length,0);let frame=0,start=0;
  function finish(){cancelAnimationFrame(frame);frame=0;for(const l of letters)l.glyph.removeAttribute('mask');stylus.setAttribute('visibility','hidden')}
  function draw(now){
    const ms=now-start,end=total*Math.min(1,ms/1740);let at=0,tip=null;
    for(const {route,glyph,length,x,i} of letters){
      const p=Math.max(0,Math.min(1,(end-at)/length));at+=length;
      if(p===1){glyph.removeAttribute('mask');continue}
      glyph.setAttribute('mask',`url(#word-ink-${i})`);route.style.strokeDasharray='1 1';route.style.strokeDashoffset=1-p;
      if(!tip){const v=route.getPointAtLength(p*length);tip=[v.x+x,v.y]}
    }
    if(tip){stylus.setAttribute('transform',`translate(${tip[0]} ${tip[1]}) scale(.026) translate(-80 -973)`)}
    stylus.setAttribute('visibility','visible');stylus.style.opacity=String(Math.min(1,ms/70,Math.max(0,(1950-ms)/210)));
    if(ms<1950)frame=requestAnimationFrame(draw);else finish();
  }
  function replay(){if(reduce.matches||document.hidden||!link.offsetWidth)return;if(frame&&performance.now()-start<350)return;cancelAnimationFrame(frame);start=performance.now();draw(start)}
  link.addEventListener('pointerenter',e=>{if(e.pointerType==='mouse')replay()});
  link.addEventListener('focus',()=>{if(link.matches(':focus-visible'))replay()});reduce.addEventListener('change',finish);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)finish()});
  if(!location.hash||location.hash==='#top'||location.hash==='#question')replay();
}
