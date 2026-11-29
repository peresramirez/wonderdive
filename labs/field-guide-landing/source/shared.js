function rankTable(host){
  host.replaceChildren(document.getElementById('rank-template').content.cloneNode(true));
  const body=host.querySelector('tbody'),status=host.querySelector('.rank-status'),rows=[...body.rows],you=rows[2],medal=you.querySelector('.rank-medal'),reduce=matchMedia('(prefers-reduced-motion: reduce)');
  let order='',previous=-1;
  function paint(t,name='You'){
    const stage=t>=5?2:t>=1.2?1:0,delta=stage===2?15:10,base=stage===2?10:0,elapsed=t-(stage===2?5:1.2);
    const score=stage?base+Math.round(delta*Math.min(1,Math.max(0,elapsed)/.75)):0;
    if(stage===previous&&you.cells[2].textContent===String(score)&&you.cells[1].firstChild.textContent===name)return;
    if(you.cells[1].firstChild.textContent!==name)you.cells[1].firstChild.textContent=name;
    if(you.cells[2].textContent!==String(score))you.cells[2].textContent=score;
    const sorted=rows.slice().sort((a,b)=>Number(b.cells[2].textContent)-Number(a.cells[2].textContent));
    const id=sorted.map(r=>rows.indexOf(r)).join('');
    if(id!==order){
      const before=sorted.map(r=>r.getBoundingClientRect().top);
      sorted.forEach((r,i)=>{body.append(r);r.cells[0].textContent=i+1});
      sorted.forEach((r,i)=>{const dy=before[i]-r.getBoundingClientRect().top;if(order&&dy&&!reduce.matches)r.animate([{transform:`translateY(${dy}px)`},{transform:'none'}],{duration:500,easing:'ease-out'})});order=id;
    }
    if(stage!==previous){previous=stage;status.textContent=['Joined the lesson · 0 points','Correct answer · +10 points','Two in a row · +10 points and a +5 streak bonus'][stage];medal.style.visibility=stage?'visible':'hidden';if(stage)WonderMotion.play(medal);else WonderMotion.stop(medal)}
  }
  return {paint};
}
function setupPublicRanks(){
  const host=document.getElementById('public-ranks'),board=rankTable(host),reduce=matchMedia('(prefers-reduced-motion: reduce)'),cycle=11;
  let t=0,id=0,last=0,visible=false,focused=false;
  function paint(){board.paint(reduce.matches?7:t);const opacity=reduce.matches?1:Math.min(1,.42+.58*t/.48,.42+.58*(cycle-t)/.6);host.style.setProperty('--rank-ink',opacity.toFixed(2))}
  function schedule(){
    cancelAnimationFrame(id);paint();
    if(reduce.matches){for(const a of host.getAnimations({subtree:true}))a.cancel();return}
    const paused=!visible||document.hidden||focused;
    for(const a of host.getAnimations({subtree:true})){if(paused)a.pause();else if(a.playState==='paused')a.play()}
    if(paused)return;last=performance.now();id=requestAnimationFrame(frame);
  }
  function frame(now){t=(t+Math.min(.1,(now-last)/1000))%cycle;last=now;paint();id=requestAnimationFrame(frame)}
  host.onfocus=()=>{focused=true;schedule()};host.onblur=()=>{focused=false;schedule()};
  new IntersectionObserver(es=>{visible=es[0].isIntersecting;schedule()},{threshold:0}).observe(host);
  document.addEventListener('visibilitychange',schedule);reduce.addEventListener('change',schedule);schedule();
}
function shareJourney(freeze){
  const $=s=>document.querySelector(s),host=$('#share-flow'),board=rankTable($('#play-ranks')),form=$('#guest-form'),name=$('#guest-name'),invite=$('#open-invite'),art=$('#play-art');
  let stage=-1,manual=false,nick='Alex',manualClock=0,last=0,raf=0;
  function show(n){
    if(stage===n)return;stage=n;
    [...host.querySelectorAll('[data-share]')].forEach((el,i)=>el.hidden=i!==n);
    $('#share-track').textContent=['1 / 3 · Invitation','2 / 3 · Join the lesson','3 / 3 · Lesson playground'][n];
    if(n===2){$('#guest-heading').textContent=`${nick}’s lesson`;WonderMotion.play(art)}
  }
  function startManual(){if(!manual){manual=true;freeze()}}
  invite.onclick=()=>{startManual();show(1);name.value='';name.focus()};
  name.onfocus=startManual;
  form.onsubmit=e=>{e.preventDefault();startManual();const v=name.value.trim();if(!v||/[\u0000-\u001f\u007f]/.test(v)){name.setCustomValidity('Enter a nickname without control characters.');name.reportValidity();return}name.setCustomValidity('');nick=v;show(2);$('#guest-heading').focus({preventScroll:true});manualClock=0;last=performance.now();tick(last)};
  name.oninput=()=>name.setCustomValidity('');
  function tick(now){manualClock+=Math.min(.1,(now-last)/1000);last=now;board.paint(matchMedia('(prefers-reduced-motion: reduce)').matches?7:manualClock,nick);if(manualClock<7&&!document.hidden)raf=requestAnimationFrame(tick)}
  function reset(active){cancelAnimationFrame(raf);WonderMotion.stop(art);host.hidden=!active;stage=-1;manual=false;nick='Alex';name.value='';name.setCustomValidity('');if(active){show(0);board.paint(0,nick)}}
  function advance(t){if(manual)return;show(t<3?0:t<7?1:2);if(stage===1)name.value=nick.slice(0,Math.max(0,Math.floor((t-3.5)*3.4)));if(stage===2)board.paint(t-7,nick)}
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&manual&&stage===2&&manualClock<7){cancelAnimationFrame(raf);last=performance.now();raf=requestAnimationFrame(tick)}});
  return {reset,advance};
}
