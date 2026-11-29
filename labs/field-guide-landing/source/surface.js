function paperRubbing(){
  const enabled=matchMedia('(hover:hover) and (pointer:fine) and (prefers-reduced-motion:no-preference)');
  let host=null,x=0,y=0,fx=0,fy=0,id=0;
  function clear(){cancelAnimationFrame(id);id=0;host?.classList.remove('rubbing');host=null}
  function paint(){id=0;if(!host)return;fx+=(x-fx)*.3;fy+=(y-fy)*.3;host.style.setProperty('--rub-x',`${fx}px`);host.style.setProperty('--rub-y',`${fy}px`);if(Math.abs(x-fx)+Math.abs(y-fy)>.5)id=requestAnimationFrame(paint)}
  document.addEventListener('pointermove',e=>{
    if(!enabled.matches||e.pointerType!=='mouse'){clear();return}
    if(e.target.closest('a,button,form,input,select,textarea,label,dialog,.settings,.j-book,.board,.desk,.rail')){clear();return}
    const next=e.target.closest('.hero,.journey,#together,.dark');if(!next){clear();return}
    const r=next.getBoundingClientRect();x=e.clientX-r.left;y=e.clientY-r.top;
    if(next!==host){clear();host=next;fx=x;fy=y;host.classList.add('rubbing')}if(!id)id=requestAnimationFrame(paint)
  },{passive:true});
  document.documentElement.addEventListener('pointerleave',clear);window.addEventListener('blur',clear);document.addEventListener('scroll',clear,{passive:true});enabled.addEventListener('change',clear);
}
