import {describeMotion} from './motion.mjs';
onmessage=({data:{paths,settings}})=>{
  try{
    const report=describeMotion(paths.map(line=>line.map(p=>p.map(v=>v*25.4))),settings);
    postMessage({seconds:report.seconds});
  }catch(error){postMessage({error:error.message});}
};
