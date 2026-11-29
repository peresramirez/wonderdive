function quizJourney({freeze,content,share}){
  const actions=document.getElementById('quiz-actions'),heading=document.getElementById('j-line');
  const steps=[
    {part:'annulus-fibrosus',q:'What keeps the soft centre inside the disc?',options:['The outer ring','The nerve root'],correct:0,why:'The tough outer ring surrounds the disc’s soft centre.'},
    {part:'nerve-root',q:'Why might a disc problem cause leg pain?',options:['The disc moves into the leg','A nearby nerve root is irritated'],correct:1,why:'A nerve root in the lower back can carry pain signals along the leg.'}
  ];
  let index=0,phase='',points=0,streak=0,gain=0,manual=false,autoBeat=-1;
  function take(){manual=true;freeze()}
  function button(text,fn){const b=document.createElement('button');b.type='button';b.textContent=text;b.onclick=()=>{take();fn()};actions.append(b)}
  function render(next,focus=false){
    phase=next;const s=steps[index];actions.replaceChildren();
    let label=`Checkpoint ${index+1} of 2 · ${points} points`,line=s.q,sub='',part='',tag='Recall what you saw';
    if(phase==='question'){
      s.options.forEach((v,i)=>button(v,()=>{if(phase!=='question')return;if(i===s.correct){gain=10+Math.min(15,5*streak);points+=gain;streak++;render('won',true)}else{streak=0;render('retry',true)}}));
    }else if(phase==='retry'){
      label='Replay · no points lost';line='Look at the highlighted part.';sub=s.why;part=s.part;tag='Relevant moment';button('Try again',()=>render('question',true));
    }else{
      label=streak>=2?`Two in a row · ${points} points`:`Correct · ${points} points`;line=streak>=2?'A streak bonus for remembering.':'That’s right.';sub=streak>=2?'10 for the answer, plus 5 for the streak.':s.why;part=s.part;tag=`+${gain} points`;
      button(index===0?'Next checkpoint →':'Share this lesson →',()=>{if(index===0){index=1;render('question',true)}else share()});
      if(index===1)button('Try again from zero',()=>{index=points=streak=0;render('question',true)});
    }
    content({part,label,line,sub,tag});actions.hidden=false;
    if(phase==='retry')WonderMotion.play(document.querySelector('[data-art="spine"]'));
    if(focus){heading.tabIndex=-1;heading.focus({preventScroll:true})}
  }
  function reset(active){actions.hidden=!active;index=points=streak=gain=0;manual=false;autoBeat=-1;phase=''}
  function advance(t){
    if(manual)return;const beat=t<6?0:t<9?1:t<12?2:t<17?3:4;if(beat===autoBeat)return;autoBeat=beat;
    if(beat<3)index=0;else index=1;
    points=[0,0,10,10,25][beat];streak=[0,0,1,1,2][beat];gain=beat===4?15:10;
    render(['question','retry','won','question','won'][beat]);
  }
  return {reset,advance};
}
