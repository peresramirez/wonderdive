function mountJourney(guide){
  const chapters=[
    ['Bring your materials','Attach files and voice notes, paste a link, and send your question.'],
    ['Watch it draw','The narrator and drawing explain one idea at a time.'],
    ['Ask the voice guide','Pause on a part. Ask out loud. Hear an answer about that part.'],
    ['Dive a level deeper','Keep watching while an extra explanation gets ready.'],
    ['Answer a checkpoint','Miss one? Revisit the moment. Get it right? Earn points.'],
    ['Share and play together','One lesson link, the same questions, a friendly leaderboard.']
  ];
  const get=id=>document.getElementById(id),objs=[...document.querySelectorAll('[data-art]')];
  const box=get('j-panel'),tabs=get('j-tabs'),menu=get('j-menu'),motion=matchMedia('(prefers-reduced-motion: reduce)');
  const tabEls=chapters.map(([name,desc],i)=>{
    const b=document.createElement('button');b.type='button';b.id='j-tab-'+i;b.setAttribute('role','tab');b.setAttribute('aria-controls','j-panel');
    const num=document.createElement('span'),text=document.createElement('span'),h=document.createElement('b'),p=document.createElement('small');
    num.className='idx';num.textContent='0'+(i+1);h.textContent=name;p.textContent=desc;text.append(h,p);b.append(num,text);tabs.append(b);
    b.onclick=()=>{select(i);menu.setAttribute('aria-expanded','false');if(menu.offsetWidth)menu.focus()};
    b.onkeydown=e=>{const j={ArrowUp:(i+5)%6,ArrowDown:(i+1)%6,Home:0,End:5}[e.key];if(j!==undefined){e.preventDefault();select(j);tabEls[j].focus()}};
    return b;
  });
  let step=0,t=0,playing=!motion.matches,inView=false,frame=0,last=0,stamp='',obj=null,key='nerve-root',speech=null,speechId='',listen=false,holdEnd=false;
  const clip=id=>guide.clips[id];
  const duration=()=>[9,Math.max(9.6,clip('lesson-0').duration+1.5),15,11,22,16][step];
  const timeOfStill=()=>[7,6,0,6,0,0][step];
  const intake=get('j-intake'),sources=[...intake.querySelectorAll('.j-file')],targets=[...intake.querySelectorAll('.j-attached span,.j-url')],send=intake.querySelector('.j-send');
  const offsets=[],notes=['Add your materials and a question to one message.','Attach the spine photo.','Add the worksheet PDF.','Include a voice note.','Paste the article link into the message.','Send the question and its materials.','Question sent. The first lesson block begins drawing.'];
  function centre(node){let x=node.offsetWidth/2,y=node.offsetHeight/2;for(let e=node;e;e=e.offsetParent){x+=e.offsetLeft;y+=e.offsetTop}return [x,y]}
  function measure(){if(step!==0||!intake.offsetWidth)return;targets.forEach((el,i)=>{const from=centre(sources[i]),to=centre(el);offsets[i]=from.map((v,k)=>v-to[k])})}
  new ResizeObserver(measure).observe(intake);
  const wave=guide.clips['q-nerve-root'].wave;
  for(let i=0;i<9;i++){const bar=document.createElement('i');bar.style.height=`${Math.max(15,wave[i*3])}%`;intake.querySelector('.j-sound-bars').append(bar)}
  function animateIntake(){
    if(!offsets.length)measure();let arrived=0;
    targets.forEach((el,i)=>{const p=Math.max(0,Math.min(1,(t-(.75+i*1.04))/.8)),u=1-(1-p)**3,[x,y]=offsets[i]||[0,0];
      el.style.opacity=String(Math.min(1,p*4));el.style.transform=motion.matches?'none':`translate(${x*(1-u)}px,${y*(1-u)-12*Math.sin(Math.PI*u)}px)`;
      if(p>0)arrived=i+1;
    });
    const idx=t>=6.6?6:t>=5.5?5:arrived,sent=idx===6;
    if(get('j-intake-note').textContent!==notes[idx])get('j-intake-note').textContent=notes[idx];
    const status=sent?'Sent':arrived?'Composing':'Draft';if(get('j-intake-status').textContent!==status)get('j-intake-status').textContent=status;
    send.textContent=sent?'✓':'↑';send.style.transform=motion.matches?'none':`scale(${1+(t>5.5&&t<6.6?.15*Math.sin((t-5.5)/1.1*Math.PI):0)})`;intake.classList.toggle('sent',sent);
  }
  function stopSound(){if(speech){speech.pause();speech=null}speechId=''}
  function syncSound(id,start){
    if(!listen||!playing||!inView||document.hidden||!id){stopSound();return}
    const offset=t-start,c=clip(id);if(offset<0){stopSound();return}
    if(speechId===id&&speech)return;
    stopSound();speechId=id;const audio=new Audio(c.src);speech=audio;
    audio.onended=()=>{if(speech!==audio)return;t=start+audio.duration;listen=false;holdEnd=false;stopSound();scene()};
    audio.currentTime=Math.min(offset,Math.max(0,c.duration-.02));audio.play().catch(()=>{if(speech===audio){listen=false;stopSound();get('j-audio-label').textContent='Hear audio';get('j-listen').setAttribute('aria-pressed','false');get('j-sub').textContent='Audio is unavailable here. Read along with the captions.'}});
  }
  function showArt(art,part=''){
    const next=objs.find(n=>n.dataset.art===art);
    if(obj!==next){if(obj)WonderMotion.stop(obj);for(const o of objs)o.hidden=o!==next;obj=next;if(playing&&inView)WonderMotion.play(obj)}
    obj.querySelectorAll('g[data-part]').forEach(g=>g.classList.toggle('j-faint',Boolean(part)&&part!==g.dataset.part));
  }
  function content({art='spine',part='',tag='',label='',line='',sub='',chips=[],which=-1,scores=false,blockNote=''}){
    showArt(art,part);get('j-tag').textContent=tag;get('j-speaker').textContent=label;get('j-line').textContent=line;get('j-sub').textContent=sub;
    get('j-scores').hidden=!scores;get('j-chips').hidden=!chips.length;
    get('j-chips').replaceChildren(...chips.map((s,i)=>{const n=document.createElement('span');n.textContent=s;if(i===which)n.className='active';return n}));
    const action=get('j-listen');action.hidden=step!==1;get('j-audio-label').textContent=listen?'Mute audio':'Hear audio';action.setAttribute('aria-pressed',String(listen));
    get('j-block-note').hidden=!blockNote;get('j-block-note').textContent=blockNote;
  }
  function scene(){
    get('j-progress').style.transform=`scaleX(${Math.min(1,t/duration())})`;
    let beat=0,id='',start=0,data;
    if(step===0){
      animateIntake();get('j-progress').style.transform=`scaleX(${Math.min(1,t/duration())})`;return;
    }else if(step===1){
      beat=t>=4?1:0;id='lesson-0';
      data={tag:beat?'The disc':'Lower back · side view',part:beat?'annulus-fibrosus':'',label:'The lesson starts playing',line:'Listen as the picture draws itself.',sub:clip(id).text,blockNote:beat?'The next block is ready.':'The next block is drawing while you watch.'};
    }else if(step===2){
      data={tag:'Lower back · side view',label:'Pause and ask',line:'What does this part do?',sub:'Choose a part on the drawing. Your voice guide explains it without losing your place.'};
    }else if(step===3){
      beat=t<3?0:t<5.5?1:t<9?2:3;
      data=[
        {part:'annulus-fibrosus',tag:'Disc',label:'A follow-up question',line:'“Can you show me inside?”',sub:'The guide prepares a bonus level. The current lesson keeps playing.'},
        {part:'annulus-fibrosus',tag:'Disc',label:'At the next scene break',line:'Your bonus level is ready.',sub:'The camera moves into the part you asked about.'},
        {art:'inside',tag:'Disc · cross-section',label:'Inside the bonus level',line:'Now look inside the disc.',sub:'The ring surrounds the softer centre. A different view answers the follow-up.'},
        {tag:'Back to the lesson',label:'Your place is saved',line:'Pick up where you left off.',sub:'The next block brings the nerve root into view.'}
      ][beat];
    }else if(step===4){
      quiz.advance(t);return;
    }else {
      share.advance(t);return;
    }
    const token=[step,beat,key,listen].join('/');
    if(token!==stamp){stamp=token;content(data)}
    if(step===3&&obj&&!motion.matches){
      const z=beat===1?1+Math.min(1,(t-3)/2.5)*.7:beat===2?1.2-.2*Math.min(1,(t-5.5)/.8):1;
      obj.style.transform=`scale(${z})`;
    }
    if(step===2)explorer.advance(t);
    syncSound(id,start);get('j-progress').style.transform=`scaleX(${Math.min(1,t/duration())})`;
  }
  function renderControls(){get('j-play').textContent=playing?'Pause tour':'Play tour';get('j-next').textContent=step===5?'First step ↺':'Next step →'}
  function select(n,user=true){
    stopSound();listen=false;holdEnd=false;key='nerve-root';stamp='';step=n;t=0;playing=!motion.matches;
    for(const o of objs){o.style.transform='';WonderMotion.stop(o)}obj=null;
    tabEls.forEach((b,i)=>{b.tabIndex=i===n?0:-1;b.setAttribute('aria-selected',String(i===n))});box.setAttribute('aria-labelledby','j-tab-'+n);
    get('j-scene').dataset.step=n;get('j-count').textContent=`${n+1} / 6`;menu.textContent=`${n+1} of 6 · ${chapters[n][0]}`;
    explorer.reset(n===2);quiz.reset(n===4);share.reset(n===5);
    if(motion.matches)t=timeOfStill();renderControls();scene();schedule();
  }
  function schedule(){cancelAnimationFrame(frame);if(!inView||document.hidden||!playing||document.getElementById('landing').hidden){stopSound();if(obj)WonderMotion.pause(obj);return}if(obj)WonderMotion.resume(obj);last=performance.now();frame=requestAnimationFrame(tick)}
  function tick(now){
    if(step===1&&listen){if(speech)t=speech.currentTime}else t+=Math.min(.1,(now-last)/1000);
    last=now;
    if(t>=duration()){if(holdEnd||step===5){t=duration();playing=false;listen=false;renderControls();scene();return}select(step+1,false);return}
    scene();frame=requestAnimationFrame(tick);
  }
  let wasPlaying=false;
  function freeze(){wasPlaying=playing;playing=false;renderControls();schedule()}
  const explorer=partExplorer(guide,{freeze,restore:()=>{playing=wasPlaying;renderControls();schedule()},highlight:k=>showArt('spine',k)});
  const quiz=quizJourney({freeze,content,share:()=>select(5)}),share=shareJourney(freeze);
  menu.onclick=()=>menu.setAttribute('aria-expanded',String(menu.getAttribute('aria-expanded')!=='true'));
  get('j-next').onclick=()=>select((step+1)%6);
  get('j-replay').onclick=()=>{select(step);playing=true;t=0;stamp='';renderControls();scene();schedule()};
  get('j-play').onclick=()=>{if(!playing&&t>=duration()){select((step+1)%6);playing=true}else if(!playing&&(step===4||step===5)){select(step);t=0;playing=true}else playing=!playing;renderControls();scene();schedule()};
  get('j-listen').onclick=()=>{if(listen){listen=false;stopSound()}else{listen=true;holdEnd=true;playing=true;t=0;stamp='';if(obj)WonderMotion.play(obj)}renderControls();scene();schedule()};
  new IntersectionObserver(es=>{inView=es[0].isIntersecting;if(inView&&obj&&t<.2&&playing)WonderMotion.play(obj);schedule()},{threshold:.15}).observe(box);
  document.addEventListener('visibilitychange',schedule);window.addEventListener('hashchange',schedule);
  const linkedStep=Number(new URLSearchParams(location.search).get('step'))-1;
  motion.addEventListener('change',()=>select(step));select(Number.isInteger(linkedStep)&&linkedStep>=0&&linkedStep<chapters.length?linkedStep:0,false);
}
