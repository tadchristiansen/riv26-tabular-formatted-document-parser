import React, { Component } from "react";
import { connect } from "react-redux";
import { uploadData } from "aws-amplify/storage";
import {
    Tooltip,
    tooltipClasses,
    IconButton,
    Button,
    LinearProgress,
    Typography,
    Box,
    RadioGroup,
    Radio,
    FormControl,
    FormControlLabel,
} from "@mui/material";
import { styled } from "@mui/material/styles";
import { v4 as uuid } from 'uuid';
import {Grid, Divider} from "semantic-ui-react";
import {
    Help as HelpIcon,
    CloudUpload as CloudUploadIcon,
    ReportProblem as ReportProblemIcon,
} from '@mui/icons-material';
import "./S3Upload.css";
import {initiateProcessing, clearProcessingState, addProcessingStatus, updateProcessingStatus, processingFinished} from "../../actions/appStateActions";
import {enqueueAppNotification} from "../../actions/notificationActions";





// Longer than the backend Lambda timeout (300s) plus one status poll (30s), so the UI
// never waits forever if the backend dies without reporting a status.
const PROCESSING_TIMEOUT_MS = 7 * 60 * 1000;

const TextOnlyTooltip = styled(({ className, ...props }) => (
    <Tooltip {...props} classes={{ popper: className }} />
))({
    [`& .${tooltipClasses.tooltip}`]: {
        color: "black",
        backgroundColor: "lightgray",
        opacity: 0.5,
        fontSize: "1em"
    }
});



class S3Upload extends Component {
    constructor(props) {
        super(props);

        this.state = {
            fileInput: {},
            confidence: 50,
            displayFileOptions: false,
            invalidFileType: false,
            fileName: "",
            isProcessing: false,
            loadingProgress: 0,
            loadingInterval: null,
            processingTimeout: null,
            displaySpecificPages: false,
            pageOption: "all",
            pageFilter: "none",
            status: "Ready",
            errorMessage: null,
        }

        this.handleChange = this.handleChange.bind(this);
        this.handleSubmit = this.handleSubmit.bind(this);
    }

    handleChange(e) {
        var conf = e.target.value;
        this.setState({confidence: conf});
    }

    handlePageSelectorChange = (e) => {
        e.preventDefault();
        if (e.target.value === "specific") {
            this.setState({
                displaySpecificPages: true,
                pageOption: "specific",
            })
        } else {
            this.setState({
                displaySpecificPages: false,
                pageOption: "all",
                pageFilter: "none",
            })
        }
    }

    handlePageFilterChange = (e) => {
        e.preventDefault();
        this.setState({
            pageFilter: e.target.value,
        })
    }

    componentWillUnmount() {
        this.clearTimers();
    }

    clearTimers = () => {
        const {loadingInterval, processingTimeout} = this.state;
        clearInterval(loadingInterval);
        clearTimeout(processingTimeout);
    }

    componentDidUpdate(prevProps) {
        if (this.props.isProcessingFinished !== prevProps.isProcessingFinished) {
            if (this.props.isProcessingFinished) {
                const {clearProcessingState} = this.props;
                this.clearTimers();
                this.setState({
                    isProcessing: false,
                    loadingProgress: 0,
                })
                clearProcessingState();
            }
        }

        if (this.props.status !== prevProps.status) {
            if (this.props.status?.status === "Error") {
                const {clearProcessingState, enqueueAppNotification, processingFinished} = this.props;
                this.clearTimers();
                this.setState({
                    loadingProgress: 0,
                    isProcessing: false,
                    status: "Error",
                });
                processingFinished();
                clearProcessingState();
                enqueueAppNotification({type: "error", message: "File processing error occurred: " + this.props.status.errorMessage});
            } else {
                this.setState({
                    status: this.props.status?.status,
                })
            }
        }
    }

    // validate file type
    fileUploaded = (e) => {
        e.preventDefault();
        let file = document.getElementById("fileUpload");
        let fileName = file.value;
        let dotIndex = fileName.lastIndexOf(".")+1;
        let fileExt = fileName.substr(dotIndex, fileName.length).toLowerCase();
        if (fileExt === "pdf" || fileExt === "jpg" || fileExt === "jpeg" || fileExt === "png") {
            this.setState({
                displayFileOptions: true,
                invalidFileType: false,
                fileName: fileName,
                displaySpecificPages: false,
                pageOption: "all",
                pageFilter: "none",
                status: "Ready",
            })
        } else {
            file.value = "";
            this.setState({
                invalidFileType: true,
            })
        }
    }

    async handleSubmit(e) {
        e.preventDefault();
        const {initiateProcessing, addProcessingStatus, updateProcessingStatus} = this.props;
        const {pageOption} = this.state;
        const selectedFile = document.getElementById("fileUpload").files;
        if (!selectedFile.length) {
            return alert("Please choose a file to upload first!");
        }
        const confidence = parseInt(document.getElementById("confidence").value);
        if (isNaN(confidence) || confidence < 0 || confidence > 100) {
            return alert("Please enter a confidence value between 0 and 100.");
        }
        let pages = [];
        if (pageOption !== "all") {
            let pageInput = document.getElementById("pages").value.split(",");
            pages = this.formatPages(pageInput);
            if (!pages.length) {
                return alert("Please enter valid page numbers, for example 1-6,9,11.");
            }
        }
        const visibility = 'protected';
        initiateProcessing();
        this.setState({
            isProcessing: true,
            status: "Uploading",
        })
        const file = selectedFile[0];
        const fileName = file.name;
        // Use the real extension (text after the last dot) so names such as "a.b.pdf" work.
        const [, , , extension] = /([^.]+)(\.(\w+))?$/.exec(fileName);
        const mimeType = (extension || "").toLowerCase();
        const keyName = uuid().concat("_").concat(fileName.replace(/\.[^/.]+$/, "")).concat("-" + mimeType);
        // The table matches finished files to this key, so keep the extension in the same case as keyName.
        const key = `${keyName}.${mimeType}`;
        const thisState = this;
        this.currentFileKey = key;
        try {
            await addProcessingStatus({id: key, status: "Uploading", expirationTime: Math.floor(new Date().getTime()/1000.0) + 604800});
            const result = await uploadData({
                key: key,
                data: file,
                options: {
                    accessLevel: visibility,
                    onProgress({ transferredBytes, totalBytes }) {
                        if (totalBytes && ((transferredBytes/totalBytes)*100) <= 50) {
                            thisState.setState({
                                loadingProgress: (transferredBytes/totalBytes)*100,
                            });
                        }
                    },
                },
            }).result;
            const info = {
                key: result.key,
                keyName: keyName,
                confidence: confidence,
                pages: pages,
                file_type: mimeType
            }
            await updateProcessingStatus({id: key, status: "Processing"});
            await uploadData({
                key: `file_info/${keyName}.json`,
                data: JSON.stringify(info),
                options: { accessLevel: visibility, contentType: 'json' },
            }).result;
            this.setProcessingTimeout();
            this.setState({
                displayFileOptions: false,
                fileName: "",
            });
        } catch (err) {
            // Any failure while starting the job must end the loading state. The Error
            // status flows through componentDidUpdate, which resets the UI and notifies the user.
            console.log("Error starting file processing: ", err);
            updateProcessingStatus({id: key, status: "Error", errorMessage: (err && err.message) || "Could not start processing"});
        }
    }

    handleProcessingTimeout = () => {
        const {updateProcessingStatus} = this.props;
        if (this.currentFileKey) {
            updateProcessingStatus({id: this.currentFileKey, status: "Error", errorMessage: "Processing timed out. Please try again."});
        }
    }

    formatPages = (pageInput) => {

        let pageArray = [];
        for (let value of pageInput) {
            let rangeIndex = value.lastIndexOf("-");
            if (rangeIndex !== -1) {
                let rangeStart = Number(value.substring(0, rangeIndex));
                let rangeEnd = Number(value.substring(rangeIndex+1, value.length));
                if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd)) {
                    continue;
                }
                for (let i = rangeStart; i < rangeEnd+1; i++) {
                    if (this.passesFilter(i)) {
                        pageArray.push(i.toString());
                    }
                }
            } else {
                let num = Number(value);
                if (Number.isInteger(num) && this.passesFilter(num)) {
                    pageArray.push(num.toString());
                }
            }
        }

        return pageArray;
    }

    passesFilter = (number) => {
        const {pageFilter} = this.state;
        if (number <= 0) {
            return false;
        } else if (pageFilter === "odd" && (number % 2 !== 0)) {
            return true;
        } else if (pageFilter === "even" && (number % 2 === 0)) {
            return true;
        } else return pageFilter === "none";
    }

    setProcessingTimeout = () => {
        let loadingInterval = window.setInterval(setProgressBar, 4800);
        const processingTimeout = window.setTimeout(this.handleProcessingTimeout, PROCESSING_TIMEOUT_MS);
        this.setState({
            loadingInterval: loadingInterval,
            processingTimeout: processingTimeout,
        })
        const that = this;
        function setProgressBar() {
            const {loadingProgress} = that.state;
            if (loadingProgress < 93) {
                that.setState({
                    loadingProgress: loadingProgress+1,
                });
            } else {
                clearInterval(loadingInterval);
            }
        }
    }

    render() {
        const {displayFileOptions, invalidFileType, fileName, isProcessing, loadingProgress,
            confidence, displaySpecificPages, pageOption, pageFilter, status} = this.state;
        return (
            <Grid style={{marginLeft: "1.66%"}}>
                <Grid.Row>
                    <Grid.Column>
                        <div className={"upload-box"}>
                            <Grid>
                                <Grid.Row style={{padding: "0px"}}>
                                    <Grid.Column verticalAlign={"middle"} textAlign={"left"}>
                                        <div className={"upload-wrapper-top"}>
                                            <span className={"upload-wrapper-top-header"}>Upload File For Processing</span>
                                        </div>
                                    </Grid.Column>
                                </Grid.Row>
                                <Grid.Row style={{padding: "0px"}}>
                                    <Grid.Column verticalAlign={"top"} textAlign={"left"}>
                                        <div className={"upload-wrapper-top-bottom"}>
                                            <span className={"upload-wrapper-top-desc"}>Please select a file for upload and fill in the requested fields.</span>
                                            <br/>
                                            <span className={"upload-wrapper-top-desc"}><strong className={"important-text"}>Only the following file formats are accepted: pdf, png, or jpg format.</strong></span>
                                        </div>
                                    </Grid.Column>
                                </Grid.Row>
                                <Grid.Row className={"upload-input-info"}>
                                    <Grid.Column className={"upload-input-info-box"} textAlign={"left"} verticalAlign={"middle"}>
                                        <div className={"upload-input-info-box-inner"}>
                                            {(isProcessing)?
                                                <Grid>
                                                    <Grid.Row style={{paddingBottom: "0px"}}>
                                                        <Grid.Column textAlign={"center"} verticalAlign={"middle"}>
                                                            <span className={"loading-message"}>
                                                                <strong>Please wait while your file is processed <span className={"loadingDots"}>...</span></strong>
                                                            </span>
                                                        </Grid.Column>
                                                    </Grid.Row>
                                                    <Grid.Row style={{paddingTop: "5px", paddingBottom: "0px"}}>
                                                        <Grid.Column>
                                                            <Box display="flex" alignItems="center">
                                                                <Box width="100%" mr={1}>
                                                                    <LinearProgress variant="determinate" value={loadingProgress} className={"progressBar"} />
                                                                </Box>
                                                                <Box minWidth={35}>
                                                                    <Typography variant="body2" color="textSecondary"
                                                                    className={"loading-num"}>{`${Math.round(
                                                                        loadingProgress,
                                                                    )}%`}</Typography>
                                                                </Box>
                                                            </Box>
                                                        </Grid.Column>
                                                    </Grid.Row>
                                                    <Grid.Row style={{paddingTop: "0px"}}>
                                                        <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                            <span className={"loading-message"} style={{color: "orange"}}>
                                                                Current Stage: {status}
                                                            </span>
                                                        </Grid.Column>
                                                    </Grid.Row>
                                                </Grid>
                                                :
                                             <div>
                                                 <Grid>
                                                     <Grid.Row>
                                                         <Grid.Column textAlign={"center"} verticalAlign={"middle"}>
                                                             <input style={{ display: 'none' }} id="fileUpload" type="file" onChange={this.fileUploaded} />
                                                             <label htmlFor="fileUpload">
                                                                 <Button variant={"outlined"} style={{width: "100%", marginLeft: "-10px"}} component={"span"}
                                                                 ><strong>Upload</strong></Button>
                                                             </label>
                                                             {(invalidFileType)?
                                                                 <span className={"invalid-file-disclaimer"}>
                                                                <ReportProblemIcon size={"sm"}/>
                                                                The file type you have selected is not valid. Only pdf, png, or jpg types are valid.
                                                            </span>
                                                                 :
                                                                 null}
                                                             {(fileName && !invalidFileType)?
                                                                 <div><span className={"file-selected-desc"}><strong>File Selected: </strong>{fileName}</span></div>
                                                                 : null}
                                                         </Grid.Column>
                                                     </Grid.Row>
                                                 </Grid>
                                                 {(displayFileOptions)?
                                                     <div>
                                                         <Divider />
                                                         <Grid>
                                                             <Grid.Row style={{paddingBottom: "0px"}}>
                                                                 <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                                     <span className={"file-options-header"}><strong>File Options</strong></span>
                                                                 </Grid.Column>
                                                             </Grid.Row>
                                                             <Grid.Row style={{padding: "0px"}}>
                                                                 <Grid.Column textAlign={"left"} verticalAlign={"top"}>
                                                                     <span className={"file-options-subheader"}>(* indicates a required field)</span>
                                                                 </Grid.Column>
                                                             </Grid.Row>
                                                         </Grid>
                                                         <br/>
                                                         <br/>
                                                         <Grid>
                                                             <Grid.Row>
                                                                 <Grid.Column textAlign={"left"} verticalAlign={"middle"} stretched={true}>
                                                                     <div className={"input-card"}>
                                                                         <Grid>
                                                                             <Grid.Row style={{paddingBottom: "0px"}}>
                                                                                 <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                                                     <label className={"label"} htmlFor="pageOption"><strong>Page Options:</strong></label>
                                                                                 </Grid.Column>
                                                                             </Grid.Row>
                                                                             <Grid.Row style={{paddingTop: "0px", paddingBottom: "0px"}}>
                                                                                 <Grid.Column>
                                                                                     <FormControl component={"fieldset"}>
                                                                                         <RadioGroup row aria-label="page-options" name="pageOption" value={pageOption} onChange={this.handlePageSelectorChange}>
                                                                                             <FormControlLabel value="all" control={<Radio style={{color: "#012144"}}/>} label="All" style={{paddingTop: "0px", paddingBottom: "0px"}}/>
                                                                                             <FormControlLabel value="specific" control={<Radio style={{color: "#012144"}} />} label="Specific Pages" style={{paddingTop: "0px", paddingBottom: "0px"}} />
                                                                                         </RadioGroup>
                                                                                     </FormControl>
                                                                                 </Grid.Column>
                                                                             </Grid.Row>
                                                                         </Grid>
                                                                         {(displaySpecificPages)?
                                                                             <Grid>
                                                                                 <Grid.Row style={{paddingBottom: "0px"}}>
                                                                                     <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                                                         <label className={"label"} htmlFor="pages"><strong>*Specific Pages (separated with commas):</strong></label>
                                                                                     </Grid.Column>
                                                                                 </Grid.Row>
                                                                                 <Grid.Row style={{padding: "0px"}}>
                                                                                     <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                                                         <div className="ui input input-value-box">
                                                                                             <input id="pages" type="text" placeholder={"eg. 1-6,9,11"} required={true}/>
                                                                                         </div>
                                                                                     </Grid.Column>
                                                                                 </Grid.Row>
                                                                                 <Grid.Row>
                                                                                     <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                                                         <span>
                                                                                             <label className={"label"} htmlFor="pageFilter"><strong>Page Filter: </strong></label>
                                                                                             <FormControl component={"fieldset"} style={{padding: "0px", marginTop: "-10px"}}>
                                                                                                 <RadioGroup row aria-label="page-filter" name="pageFilter" value={pageFilter} onChange={this.handlePageFilterChange}>
                                                                                                     <FormControlLabel value="none" control={<Radio style={{color: "orange"}}/>} label="None" style={{padding: "0px"}}/>
                                                                                                     <FormControlLabel value="even" control={<Radio style={{color: "orange"}} />} label="Even Only" style={{padding: "0px"}}/>
                                                                                                     <FormControlLabel value="odd" control={<Radio style={{color: "orange"}} />} label="Odd Only" style={{padding: "0px"}}/>
                                                                                                </RadioGroup>
                                                                                            </FormControl>
                                                                                         </span>
                                                                                     </Grid.Column>
                                                                                 </Grid.Row>
                                                                             </Grid>
                                                                             :
                                                                             null
                                                                         }
                                                                         <br/>
                                                                         <br/>
                                                                         <Grid>
                                                                             <Grid.Row style={{paddingBottom: "0px", paddingTop: "0px"}}>
                                                                                 <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                        <span>
                                                            <label className={"label"} htmlFor="confidence"><strong>*Confidence (0-100):</strong></label>
                                                            <TextOnlyTooltip title="Confidence acts as a filter of the results. The recommended default value is 50." aria-setsize="15" placement="right">
                                                            <IconButton style={{padding: "5px"}}>
                                                                <HelpIcon />
                                                            </IconButton>
                                                        </TextOnlyTooltip>
                                                        </span>
                                                                                 </Grid.Column>
                                                                             </Grid.Row>
                                                                             <Grid.Row style={{padding: "0px"}}>
                                                                                 <Grid.Column textAlign={"left"} verticalAlign={"middle"}>
                                                                                     <div className={"ui input input-value-box"}>
                                                                                         <input type="number" id="confidence" min="0" max="100"
                                                                                                value={confidence} label="Confidence (0-100)"
                                                                                                onChange={this.handleChange}
                                                                                         required={true}
                                                                                         />
                                                                                     </div>
                                                                                 </Grid.Column>
                                                                             </Grid.Row>
                                                                         </Grid>
                                                                     </div>
                                                                 </Grid.Column>
                                                             </Grid.Row>
                                                         </Grid>

                                                         <Grid>
                                                             <Grid.Row>
                                                                 <Grid.Column textAlign={"center"} verticalAlign={"middle"} style={{paddingTop: "0px"}}>
                                                                     <button type="submit" id="submit-btn" className="ui secondary button"
                                                                             onClick={this.handleSubmit}>
                                                                         <Grid>
                                                                             <Grid.Row columns={2} style={{marginLeft: "-7px"}}>
                                                                                 <Grid.Column width={12} textAlign={"center"} verticalAlign={"middle"}>
                                                                                     Process File
                                                                                 </Grid.Column>
                                                                                 <Grid.Column width={4} style={{marginLeft: "-7px"}} textAlign={"center"} verticalAlign={"middle"}>
                                                                                     <CloudUploadIcon/>
                                                                                 </Grid.Column>
                                                                             </Grid.Row>
                                                                         </Grid>
                                                                     </button>
                                                                 </Grid.Column>
                                                             </Grid.Row>
                                                         </Grid>
                                                     </div>
                                                     : null}
                                             </div>
                                            }
                                            <Divider />
                                            <div>
                                                <span className={"post-processing-info"}>After the file is processed, the output data will appear in the table.</span>
                                            </div>
                                        </div>
                                    </Grid.Column>
                                </Grid.Row>
                            </Grid>
                        </div>
                    </Grid.Column>
                </Grid.Row>
            </Grid>
        )
    }
}

const mapStateToProps = (state) => {
    return {
        isProcessingFinished: state.appState.processingFinished,
        status: state.appState.status,
    };
};

const mapDispatchToProps = {
    initiateProcessing,
    clearProcessingState,
    addProcessingStatus,
    updateProcessingStatus,
    enqueueAppNotification,
    processingFinished
};


export default connect(mapStateToProps, mapDispatchToProps)(S3Upload);