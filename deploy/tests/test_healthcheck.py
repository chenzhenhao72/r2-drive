import pathlib, subprocess, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class HealthcheckTests(unittest.TestCase):
    def test_health_rejects_database_disconnect_response(self):
        image=subprocess.run(['docker','image','inspect','node:24.20.0-bookworm-slim'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if image.returncode: self.skipTest('node test image missing')
        script=r'''const http=require('http'), {spawn}=require('child_process');let ready=true;
const s=http.createServer((req,res)=>{res.statusCode=ready?200:503;res.end(JSON.stringify(ready?{ok:true,database:'ready'}:{ok:false,database:'unavailable'}))});
function check(){return new Promise(resolve=>spawn('node',['/check.cjs'],{stdio:'ignore'}).on('close',resolve));}
s.listen(3000,'127.0.0.1',async()=>{const first=await check();ready=false;const second=await check();s.close(()=>process.exit(first===0&&second!==0?0:1));});'''
        result=subprocess.run(['docker','run','--rm','--network','none','--platform','linux/amd64','-v',str(ROOT/'deploy/healthcheck.cjs')+':/check.cjs:ro','--entrypoint','node','node:24.20.0-bookworm-slim','-e',script],capture_output=True,text=True,timeout=45)
        self.assertEqual(result.returncode,0,'isolated healthcheck accepted an unavailable database response')
if __name__=='__main__': unittest.main(verbosity=2)
