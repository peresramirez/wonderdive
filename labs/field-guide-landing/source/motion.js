// The stage owns the clock. F13 artwork contributes geometry, never executable code.
const WonderMotion=(()=>{
  const active=new Map();
  const ease='cubic-bezier(.22,.72,.24,1)';
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const run=(node,keys,ms,delay=0)=>node.animate(keys,{duration:ms,delay,easing:ease,fill:'backwards'});
  const parts=(svg,words)=>[...svg.querySelectorAll('g[data-part]')].filter(g=>words.includes(g.dataset.part));
  function stop(host){for(const a of active.get(host)||[])a.cancel();active.delete(host)}
  function play(host){
    stop(host);if(reduced.matches)return;
    const svg=host.querySelector('svg[data-asset]');if(!svg)return;
    const tracks=[];active.set(host,tracks);
    function motion(nodes,keys,ms,delay=0,stagger=0){
      nodes.forEach((n,i)=>{n.style.transformBox='fill-box';n.style.transformOrigin='center';tracks.push(run(n,keys,ms,delay+i*stagger))});
    }
    const asset=svg.dataset.asset;
    if(asset==='journal'){
      motion(parts(svg,['cover','page','page edge']),[{transform:'scaleX(.35) skewY(-4deg)',opacity:.35},{transform:'none',opacity:1}],760,0,25);
      motion(parts(svg,['fern stem','fern leaflet']),[{transform:'translateY(5px) scale(.65)',opacity:0},{transform:'none',opacity:1}],550,400,19);
    }else if(asset==='bridge'||asset==='lumbar'||asset==='disctop'||asset==='medal'){
      // Trace the real contour of each path; don't invent centre lines for unlabelled cables.
      [...svg.querySelectorAll('path')].forEach((p,i)=>{
        const l=p.getTotalLength();if(!l)return;
        tracks.push(run(p,[{stroke:'#435a48',strokeWidth:1.4,strokeDasharray:`${l} ${l}`,strokeDashoffset:l,fillOpacity:0},{offset:.66,stroke:'#435a48',strokeWidth:1.1,strokeDasharray:`${l} ${l}`,strokeDashoffset:0,fillOpacity:.12},{stroke:'transparent',strokeWidth:0,strokeDasharray:`${l} ${l}`,strokeDashoffset:0,fillOpacity:1}],1250,10*i));
      });
    }else if(asset==='filmstrip'){
      tracks.push(run(svg,[{transform:'translateX(-10%) scale(.94)',opacity:.35},{transform:'none',opacity:1}],700));
      const frames=parts(svg,['frame','window','body panel','wheel rim']).sort((a,b)=>a.getBBox().x-b.getBBox().x);
      motion(frames,[{opacity:.06},{opacity:1}],560,220,90);
    }else if(asset==='mic'){
      motion(parts(svg,['body','grille']),[{transform:'rotate(-3deg)'},{transform:'rotate(2deg)'},{transform:'none'}],1250);
    }else if(asset==='trophy'){
      motion([svg],[{transform:'translateY(12%) scale(.91)'},{offset:.6,transform:'translateY(-4%) scale(1.025)'},{transform:'none'}],1000);
      motion(parts(svg,['cup body','cup interior','handle']),[{filter:'brightness(1)'},{filter:'brightness(1.32)'},{filter:'brightness(1)'}],850,650,40);
    }
  }
  function pause(host){for(const a of active.get(host)||[])a.pause()}
  reduced.addEventListener('change',()=>{if(reduced.matches)for(const h of active.keys())stop(h)});
  function resume(host){for(const a of active.get(host)||[])if(a.playState==='paused')a.play()}
  return {play,stop,pause,resume};
})();
