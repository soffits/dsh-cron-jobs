import { CronJobs } from './controller.js'

export function startJobs(options) {
  const jobs = new CronJobs(options).start()
  return {
    runners: jobs.scheduledRunners(),
    stop() {
      jobs.stop()
    },
  }
}
