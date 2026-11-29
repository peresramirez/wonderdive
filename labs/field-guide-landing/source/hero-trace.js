function wireTrace(button, mount, geometry, silhouette){
  const reduced=matchMedia('(prefers-reduced-motion: reduce)'),touch=matchMedia('(hover: none)');
  let prepared=false,seen=false,started=0;
  function build(){
    if(prepared)return;prepared=true;
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
    svg.setAttribute('viewBox',`0 0 ${geometry.size.join(' ')}`);svg.setAttribute('aria-hidden','true');
    let surface=svg;
    if(silhouette){
      const defs=document.createElementNS(ns,'defs'),clip=document.createElementNS(ns,'clipPath');clip.id='explorer-silhouette';clip.setAttribute('clipPathUnits','userSpaceOnUse');
      for(const [shape,transform] of silhouette){const p=document.createElementNS(ns,'path');p.setAttribute('d',shape);p.setAttribute('transform',transform);p.setAttribute('clip-rule','evenodd');clip.append(p)}
      defs.append(clip);surface=document.createElementNS(ns,'g');surface.setAttribute('clip-path','url(#explorer-silhouette)');svg.append(defs,surface);
    }
    // Keep the tracer's paint order; schedule prominent contours before fine detail.
    const layers=(silhouette?geometry.paths.slice(1):geometry.paths).map(([color,x,y,d],i)=>{
      const rgb=color.slice(1).match(/../g).map(v=>parseInt(v,16));
      const paper=Math.min(...rgb)>170&&Math.max(...rgb)-Math.min(...rgb)<56;
      return {color,x,y,d,i,paper,weight:paper?0:d.length};
    });
    const order=new Map([...layers].sort((a,b)=>b.weight-a.weight).map((o,k)=>[o.i,k]));
    for(const {color,x,y,d,i,paper} of layers){
      const p=document.createElementNS(ns,'path'),rank=order.get(i);
      p.setAttribute('d',d);p.setAttribute('transform',`translate(${x} ${y})`);p.setAttribute('fill',color);
      const ink=!paper&&rank<180;
      p.setAttribute('class',ink?'inkline':'pigment');
      if(ink){p.setAttribute('pathLength','1');p.setAttribute('stroke-linejoin','round');p.setAttribute('stroke-linecap','round')}
      p.style.setProperty('--start',`${ink?Math.round(rank*15):paper&&!silhouette?0:Math.round(1650+rank*2.65)}ms`);
      surface.append(p);
    }
    for(const {name,d,x,y,sx,sy} of geometry.features){
      const p=document.createElementNS(ns,'path'),eye=name.startsWith('eye');
      p.setAttribute('d',d);p.setAttribute('data-feature',name);
      p.setAttribute('transform',`translate(${x} ${y}) scale(${sx} ${sy})`);
      p.setAttribute('fill',eye?'#3b302a':'#564031');p.setAttribute('stroke',eye?'#3b302a':'#564031');
      p.setAttribute('stroke-width',eye?'.55':'.18');p.setAttribute('vector-effect','non-scaling-stroke');
      p.setAttribute('class','face-detail');surface.append(p);
    }
    mount.append(svg);
  }
  function draw(force=false){
    build();const now=performance.now();
    if(!force&&seen&&now-started<5100)return;
    seen=true;started=now;button.classList.remove('sketching');void mount.offsetWidth;
    button.classList.add('sketching');
  }
  button.onpointerenter=e=>{if(e.pointerType==='mouse')draw()};
  button.onfocus=()=>{if(button.matches(':focus-visible'))draw()};
  button.onclick=()=>draw(true);
  new IntersectionObserver((es,observer)=>{
    if(es.some(e=>e.isIntersecting)&&(silhouette||touch.matches||reduced.matches)){if(!seen)draw();observer.disconnect()}
  }).observe(button);
}
