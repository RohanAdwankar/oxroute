export function WorkingBubbles(){
  return <span role="status" aria-label="Working" className="working-bubbles inline-flex h-4 shrink-0 items-center gap-[3px]" >{[0,1,2].map(index=><span key={index} style={{animationDelay:`${index*140}ms`}} className="h-[3px] w-[3px] rounded-full bg-current"/>)}</span>;
}
