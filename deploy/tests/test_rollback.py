import unittest
import test_rollback_race as fixture
class RollbackTests(unittest.TestCase):
 def test_stop_only_our_app(self):
  result,calls,running=fixture.RollbackRaceTests().scenario('clean','--stop')
  self.assertEqual(result.returncode,0,result.stderr);self.assertEqual(running,'false');self.assertIn('docker stop appid',calls);self.assertNotIn('down',calls);self.assertNotIn('volume rm',calls)
 def test_collision_never_stops_anything(self):
  result,calls,_=fixture.RollbackRaceTests().scenario('legacy','--stop')
  self.assertNotEqual(result.returncode,0);self.assertNotIn('docker stop',calls)
if __name__=='__main__':unittest.main(verbosity=2)
