
const $=id=>document.getElementById(id), slides=[...document.querySelectorAll('.slide')], notes=pitchNotes;
document.querySelectorAll('[data-replay]').forEach(button=>button.addEventListener('click',()=>button.closest('.slide').getAnimations({subtree:true}).forEach(a=>{a.currentTime=0;a.play()})));
const logo=$('pitch-logo').content.firstElementChild,stillLogo=logo.cloneNode(true);
stillLogo.querySelectorAll('defs,.mark-stylus').forEach(el=>el.remove());
slides.forEach((s,i)=>{s.insertAdjacentHTML('afterbegin','<header class="mast"><span class="brand" role="img" aria-label="Wonderdive"></span><span>Big Berlin Hack 2026</span></header>');s.querySelector('.brand').append((i===0?logo:stillLogo).cloneNode(true));s.insertAdjacentHTML('beforeend',`<footer class="foot">${i===0?'Javier Peres':''}</footer>`)});
const DEFAULT_CLIP='/pitch/wonderdive-demo-45s.mp4?v=2',DEFAULT_POSTER='/pitch/wonderdive-demo-45s-poster.jpg?v=2',vidPlay=$('vidPlay');
let slide=0,objectUrl=null;
function pause(){$('movie').pause()}
vidPlay.onclick=()=>{const p=$('movie').play();if(p&&p.catch)p.catch(()=>{})};
const seq=document.querySelector('.sequence'),cells=[...seq.querySelectorAll('.cell')],motion=matchMedia('(prefers-reduced-motion:reduce)');let reel=0;
function paintReel(t){const active=Math.min(5,Math.floor(t/5));seq.style.setProperty('--played',Math.min(99.85,t/30*100)+'%');$('headtime').textContent='0:'+String(Math.floor(t)).padStart(2,'0');cells.forEach((c,j)=>{const readyAt=[0,0,0,7,15,23][j],state=j<active?'played':j===active?'playing':t>=readyAt?'ready':t>=readyAt-8?'building':'queued';if(c.dataset.state!==state){c.dataset.state=state;c.querySelector('.state').textContent={played:'✓ Played',playing:'▶ Playing',ready:'✓ Ready',building:'Drawing…',queued:'Queued'}[state]}})}
function startReel(){cancelAnimationFrame(reel);paintReel(0);if(seq.closest('section').hidden||motion.matches||document.hidden)return;const started=performance.now();function step(now){paintReel(Math.min(29.99,((now-started)/1000%20)*1.7));reel=requestAnimationFrame(step)}reel=requestAnimationFrame(step)}
const meet=$('meetPlayer'),meetSlide=meet.closest('.slide'),peekTyped=$('peekTyped'),peekPh=$('peekPlaceholder'),MEET_Q='What happens to a spinal disc when you bend?';let meetFrame=0,meetChars=-1;
function resetMeet(){cancelAnimationFrame(meetFrame);meetFrame=0;meetChars=-1;delete meet.dataset.stage;delete meet.dataset.btn;peekTyped.textContent='';peekPh.hidden=false}
function paintMeet(t){const stage=t<4.15?'input':t<9.25?'video':'fade';if(meet.dataset.stage!==stage)meet.dataset.stage=stage;if(stage==='input'){const chars=t<.7?0:Math.min(MEET_Q.length,Math.floor((t-.7)/(2.4/MEET_Q.length))+1);if(chars!==meetChars){meetChars=chars;peekTyped.textContent=MEET_Q.slice(0,chars);peekPh.hidden=chars>0}const btn=t>=3.48&&t<3.9?'pressed':t>=3.18&&t<4.05?'aim':'';if((meet.dataset.btn||'')!==btn){if(btn)meet.dataset.btn=btn;else delete meet.dataset.btn}}else if(meet.dataset.btn)delete meet.dataset.btn}
function startMeet(){resetMeet();if(meetSlide.hidden||motion.matches||document.hidden)return;const started=performance.now();function step(now){if(meetSlide.hidden||motion.matches||document.hidden){resetMeet();return}paintMeet(((now-started)/1000)%9.55);meetFrame=requestAnimationFrame(step)}step(started)}
function syncMotion(){document.querySelectorAll('button[data-replay]').forEach(b=>b.disabled=motion.matches);startReel();startMeet()}
motion.addEventListener('change',syncMotion);syncMotion();document.addEventListener('visibilitychange',()=>{startReel();startMeet()});
const activeMark=slides[0].querySelector('.mark-svg'),stylus=activeMark.querySelector('.mark-stylus');let logoSlide=-1,logoFrame=0;
function finishLogo(){cancelAnimationFrame(logoFrame);logoFrame=0;activeMark.querySelectorAll('.mark-letter').forEach(g=>{g.removeAttribute('mask');g.removeAttribute('visibility')});stylus.setAttribute('visibility','hidden')}
function syncLogo(){
  if(logoSlide===slide)return;
  finishLogo();logoSlide=slide;
  const brand=slides[slide].querySelector('.brand');
  if(activeMark.parentElement!==brand){activeMark.replaceWith(stillLogo.cloneNode(true));brand.replaceChildren(activeMark)}
  if(document.hidden||motion.matches)return;
  const letters=[...activeMark.querySelectorAll('[data-letter]')].map(g=>{const path=g.querySelector('mask path');return {path,glyph:g.querySelector('.mark-letter'),mask:path.parentNode.id,x:g.transform.baseVal.getItem(0).matrix.e,len:path.getTotalLength()}});
  const total=letters.reduce((a,l)=>a+l.len,0),start=performance.now();
  function trace(now){
    const ms=now-start;if(ms>=1950){finishLogo();return}
    let remaining=total*Math.min(1,ms/1740),tip=null;
    for(const {path,glyph,mask,x,len} of letters){
      const progress=Math.max(0,Math.min(1,remaining/len));remaining-=len;
      glyph.setAttribute('visibility',progress===0?'hidden':'visible');
      if(progress===1){glyph.removeAttribute('mask');continue}
      glyph.setAttribute('mask',`url(#${mask})`);path.style.strokeDasharray='1 1';path.style.strokeDashoffset=1-progress;
      if(!tip){const p=path.getPointAtLength(progress*len);tip=[p.x+x,p.y]}
    }
    if(tip)stylus.setAttribute('transform',`translate(${tip.join(' ')}) scale(.026) translate(-80 -973)`);
    stylus.setAttribute('visibility','visible');stylus.style.opacity=Math.min(1,ms/70,(1950-ms)/210);
    logoFrame=requestAnimationFrame(trace)
  }
  trace(start)
}
motion.addEventListener('change',finishLogo);document.addEventListener('visibilitychange',()=>{if(document.hidden)finishLogo()});
function go(i){pause();slide=Math.max(0,Math.min(slides.length-1,i));slides.forEach((s,n)=>s.hidden=n!==slide);syncLogo();startReel();startMeet();$('folio').textContent=(slide+1)+' / '+slides.length;$('prev').disabled=!slide;$('next').disabled=slide===slides.length-1;$('qrskip').hidden=!slides[slide].matches('.end,.tech');history.replaceState(null,'','#'+(slide+1))}
$('qrskip').onclick=()=>go(slides.length-1);
$('prev').onclick=()=>go(slide-1);$('next').onclick=()=>go(slide+1);
$('notes').onclick=()=>{pause();const n=notes[slide],isDemo=slides[slide].id==='demo';$('noteTitle').textContent=n.cue;$('meta').textContent=n.time+' · '+(isDemo?'Film only':n.words+' words · ≈'+Math.round(n.words*60/90)+' s at a slow 90 wpm');$('words').textContent=n.text;$('clipTools').hidden=!isDemo;$('dialog').showModal()};
$('close').onclick=()=>$('dialog').close();
function bindMovie(v){v.onplay=()=>{vidPlay.hidden=true};v.onended=()=>{vidPlay.hidden=false};v.onerror=clipError;return v}
function makeVideo(src=DEFAULT_CLIP){const v=document.createElement('video');v.id='movie';v.controls=true;v.playsInline=true;v.preload='metadata';v.poster=DEFAULT_POSTER;if(src)v.src=src;v.setAttribute('aria-label','Finalist demo video');return bindMovie(v)}
function clearClip(){if(objectUrl)URL.revokeObjectURL(objectUrl);objectUrl=null;$('movie').pause();$('movie').replaceWith(makeVideo());vidPlay.hidden=false;$('file').value='';$('fileStatus').textContent='Default 45 s video selected.'}
function clipError(){if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=null}$('fileStatus').textContent='Video could not play.'}
bindMovie($('movie'));
$('clear').onclick=clearClip;
$('file').onchange=e=>{
  const clip=e.target.files[0];if(!clip)return;
  if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=null}
  const mime=clip.type.toLowerCase(),v=document.createElement('video');
  if(!/^video\/[a-z0-9.+-]+$/.test(mime)||!v.canPlayType(mime)){
    $('fileStatus').textContent='Choose a supported video, such as MP4.';return;
  }
  const url=URL.createObjectURL(new Blob([clip],{type:mime})),scheme=url.trim().toLowerCase();
  if(scheme.startsWith('javascript:')||scheme.startsWith('vbscript:')||scheme.startsWith('data:')||!scheme.startsWith('blob:')){
    URL.revokeObjectURL(url);return;
  }
  objectUrl=url;$('movie').replaceWith(makeVideo(url));vidPlay.hidden=false;
  $('fileStatus').textContent='Local video selected.';
};
$('full').onclick=async()=>{try{if(!document.fullscreenElement)await document.documentElement.requestFullscreen();else await document.exitFullscreen()}catch{$('full').textContent='Use browser fullscreen'}};
document.addEventListener('keydown',e=>{if(e.altKey||e.ctrlKey||e.metaKey||$('dialog').open||e.target.matches('input'))return;if(['ArrowRight','ArrowDown','PageDown','ArrowLeft','ArrowUp','PageUp','Home','End'].includes(e.key)){e.preventDefault();e.stopPropagation();go(['ArrowRight','ArrowDown','PageDown'].includes(e.key)?slide+1:['ArrowLeft','ArrowUp','PageUp'].includes(e.key)?slide-1:e.key==='Home'?0:slides.length-1)}else if(e.key.toLowerCase()==='n')$('notes').click()},true);
addEventListener('hashchange',()=>{const n=Number(location.hash.slice(1));if(n>=1&&n<=slides.length&&n-1!==slide)go(n-1)});
go(Number(location.hash.slice(1))||location.hash==='#0'?Number(location.hash.slice(1))-1:0);
