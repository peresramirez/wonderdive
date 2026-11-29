function partExplorer(guide,{freeze,restore,highlight}){
  const $=s=>document.querySelector(s),fig=$('#j-figure'),spine=$('[data-art="spine"]'),svg=spine.querySelector('svg'),cue=$('#part-cue'),sample=$('#part-example'),modal=$('#part-modal'),pick=$('#part-pick'),tpl=$('#part-template');
  const groups=[...svg.querySelectorAll('g[data-part]')],unique=new Map(groups.map(g=>[g.dataset.part,g]));
  const initial='annulus-fibrosus';let enabled=false,dismissed=false,chosen=initial,origin=null,audio=null,turn=0,previewOn=false;
  function populate(card,k){
    card.replaceChildren(tpl.content.cloneNode(true));card.querySelector('h4').textContent=guide.parts[k];
    card.querySelector('blockquote').textContent='“'+guide.clips['q-'+k].text+'”';card.querySelector('.part-answer').textContent=guide.clips['a-'+k].text;
    card.querySelector('.part-close').onclick=card===sample?dismiss:()=>modal.close();
    card.querySelector('.part-listen').onclick=card===sample?()=>open(k,cue,true):()=>{if(audio){silence();return}hear(k)};
  }
  function silence(){
    ++turn;if(audio)audio.pause();audio=null;
    const b=modal.querySelector('.part-listen');if(b){b.lastElementChild.textContent='Hear audio';b.setAttribute('aria-pressed','false')}
  }
  function hear(k){
    silence();const seq=turn,b=modal.querySelector('.part-listen');b.lastElementChild.textContent='Mute audio';b.setAttribute('aria-pressed','true');
    function speak(id,next){if(seq!==turn||!modal.open)return;audio=new Audio(guide.clips[id+k].src);audio.onended=next;audio.play().catch(()=>{if(seq===turn)silence()})}
    speak('q-',()=>speak('a-',silence));
  }
  function open(k,from,sound=false){
    if(!enabled||!unique.has(k)||modal.open)return;
    chosen=k;origin=from;dismissed=true;freeze();previewOn=false;sample.hidden=true;highlight(k);cue.hidden=true;populate(modal,k);
    modal.querySelector('h4').id='part-title';modal.showModal();if(sound)hear(k);
  }
  modal.addEventListener('close',()=>{silence();if(enabled){cue.hidden=false;highlight('');origin?.focus({preventScroll:true});restore()}});
  modal.onclick=e=>{if(e.target===modal){const r=modal.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)modal.close()}};
  function dismiss(){dismissed=true;sample.hidden=true;previewOn=false;cue.hidden=false;highlight('');cue.focus({preventScroll:true})}
  cue.onclick=()=>open(initial,cue);
  for(const [k,g] of unique){const name=guide.parts[k];if(!name)continue;pick.add(new Option(name,k));g.setAttribute('role','button');g.setAttribute('aria-label','Explore '+name);g.setAttribute('aria-haspopup','dialog')}
  pick.onchange=()=>{open(pick.value,pick);pick.selectedIndex=0};
  spine.onclick=e=>{const g=e.target.closest('[data-part]');if(g)open(g.dataset.part,unique.get(g.dataset.part))};
  spine.onkeydown=e=>{const g=e.target.closest('[data-part]');if(g&&(e.key==='Enter'||e.key===' ')){e.preventDefault();open(g.dataset.part,g)}};
  // Pin the cue to a point inside the actual outer ring, not a screen coordinate.
  function anchor(){
    if(!enabled||!fig.offsetWidth)return;
    const path=unique.get(initial).querySelector('path'),b=path.getBBox(),m=path.getScreenCTM();if(!m)return;
    let pt=new DOMPoint(b.x+b.width*.2,b.y+b.height*.5);
    if(!path.isPointInFill(pt))pt=path.getPointAtLength(path.getTotalLength()*.12);
    const a=pt.matrixTransform(m),r=fig.getBoundingClientRect();cue.style.left=(a.x-r.left)+'px';cue.style.top=(a.y-r.top)+'px';
  }
  new ResizeObserver(anchor).observe(fig);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)silence()});
  function reset(active){
    enabled=false;if(modal.open)modal.close();silence();enabled=active;dismissed=previewOn=false;chosen=initial;sample.hidden=cue.hidden=true;
    svg.setAttribute('aria-hidden',String(!active));svg.setAttribute('role',active?'group':'img');svg.setAttribute('aria-label','Parts of the lower spine');
    for(const g of unique.values())g.setAttribute('tabindex',active?'0':'-1');
    $('#part-tools').hidden=!active;if(active){populate(sample,initial);requestAnimationFrame(anchor)}
  }
  function advance(t){
    if(!enabled||modal.open)return;
    const show=!dismissed&&t>=2.7&&t<12;
    if(show!==previewOn){previewOn=show;sample.hidden=!show;highlight(show?initial:'')}
    cue.hidden=show;cue.classList.toggle('demonstrating',!dismissed&&t<2.7);if(t<.14)anchor();
  }
  return {reset,advance};
}
